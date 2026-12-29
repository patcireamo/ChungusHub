import type {
	Chat,
	GroupMember,
	Message,
	MessageAttachment,
	EditAction,
	DeleteAction,
	RegenerateAction,
	BranchLabel
} from '$lib/types/chat';
import type { LLMMessage } from '$lib/types/llm';
import { db } from '$lib/services/database';
import { chatStore } from './chat.svelte';
import { toastStore } from './toast.svelte';
import { llmService } from '$lib/services/llm/provider';
import { notifySound } from '$lib/services/notificationSound';
import { findActivePath, findDeepestLeafFromNode } from '$lib/utils/message-tree';
import { buildPromptMessages, type BuiltPrompt, type PromptBuildContext } from '$lib/utils/prompt-builder';
import { promptHoldStore } from './promptHold.svelte';
import type { HoldGate } from '$lib/config/prompt-hold';
import { joinContinuation } from '$lib/utils/continuation';
import { featurePromptsStore } from '$lib/stores/featurePrompts.svelte';
import {
	chatLorebookClaim,
	chatMutedLorebookClaim,
	chatPersonaClaim,
	chatPersonaEntry,
	chatPresetClaim
} from '$lib/utils/chat-setup';
import { chatCastStore } from './chatCast.svelte';
import { resolveMacroValues, substitute } from '$lib/macros';
import { buildLiveMacroContext } from '$lib/utils/live-macro-context';
import { memoryStore } from '$lib/memory/store.svelte';
import { spriteStore } from './sprites.svelte';
import { steeringStore } from './steering.svelte';
import { steeringTargetForChat } from '$lib/types/steering';
import type { LorebookTrigger } from '$lib/lorebook/types';
import { countMessages, tokenCalibration } from '$lib/tokenizer';
import {
	groupMemberById,
	isGroupChat,
	orderedGroupMembers,
	planGroupSpeakers,
	replaceNeedsConfirm,
	replaceRemovalFor
} from '$lib/utils/group-plan';
import { groupSpeakerPicker, type GroupSpeakerPurpose } from './groupSpeakerPicker.svelte';

/**
 * The texts of the one-shot notes the commit REALLY spent, for the chat's reuse list.
 *
 * The request names what rode the prompt; the commit answers with what it actually deleted,
 * and the two differ when a note was edited to permanent or deleted while the model was
 * writing. Listing such a note as spent would show it under Recent while it is still armed
 * and about to inject again.
 */
function spentSteeringTexts(
	rode: { id: string; text: string }[],
	result: { spentSteeringIds: string[] }
): string[] {
	const spent = new Set(result.spentSteeringIds);
	return rode.filter((note) => spent.has(note.id)).map((note) => note.text);
}

interface GenerationOutcome {
	messageId: string | null;
	cancelled: boolean;
	aborted: boolean;
	reattached: boolean;
}

/** A Replace of the newest turn, pinned to the target and speaker chosen before any dialog. */
export interface LastReplacePlan {
	chatId: string;
	messageId: string;
	note?: string;
	speakerCharacterId: string | null;
	count: number;
	branches: number;
	needsConfirm: boolean;
}

class MessageStore {
	abortController = $state<AbortController | null>(null);
	private isProcessing = $state(false);

	/** A generation is in flight ANYWHERE, not merely in the chat on screen: walking into
	 *  another chat must not read as idle and let a second generation start beside the
	 *  first, since both would share the one abort controller below. A reply this page did
	 *  not start counts too, and has to: it will be committed into the open chat's rows, so
	 *  an edit, a delete or a retry run beside it forks the lineage it is about to attach to
	 *  and the reply that was paid for is refused at commit time. */
	isStreaming = $derived(chatStore.stream !== null || chatStore.visibleLiveElsewhere !== null);

	/** True (with a toast) while a generation or another tree mutation is in flight.
	 *  Edits, deletes, branching and branch navigation must wait: running them mid-stream
	 *  can fork the lineage the streaming turn is about to attach to, delete its parent,
	 *  or start a second concurrent generation over the same streaming state. Public so UI
	 *  surfaces can ask BEFORE tearing down their own state (e.g. closing an editor whose
	 *  draft would otherwise be lost to a rejected call). */
	warnIfBusy(): boolean {
		if (!this.busy) return false;
		// A held request is busy too (its turn is one press away from existing), but saying
		// "still generating" about a prompt that has not left the browser sends the reader
		// looking for a Stop button that is not the answer.
		toastStore.warning(
			promptHoldStore.holding
				? 'A prompt is waiting for your review. Send it or cancel it first.'
				: 'A reply is still generating. Wait for it, or stop it first.'
		);
		return true;
	}

	/** What `warnIfBusy` refuses, asked without the toast. */
	get busy(): boolean {
		return promptHoldStore.holding || this.isProcessing || this.isStreaming;
	}

	/** One-shot speaker selection for the next send: a member id, `'round'`, or null. */
	private choice = $state<{
		chatId: string;
		leafId: string | null;
		viewRevision: number;
		value: string;
	} | null>(null);

	/** While a round is running: the current speaker and its step, e.g. `Elara · 2/3`. */
	roundProgress = $state<string | null>(null);

	/** Set by Stop so a round stops before asking for the next answer, even between calls. */
	private stopRequested = false;

	get groupChoice(): string | 'round' | null {
		const choice = this.choice;
		const state = chatStore.currentChatState;
		if (!choice || !state) return null;
		if (state.chat.id !== choice.chatId) return null;
		if ((state.chat.activeLeafId ?? null) !== choice.leafId) return null;
		if (choice.viewRevision !== chatStore.viewRevision) return null;
		if (!isGroupChat(state.chat)) return null;
		if (choice.value !== 'round' && !groupMemberById(state.chat, choice.value)) return null;
		return choice.value;
	}

	set groupChoice(value: string | 'round' | null) {
		this.chooseSpeaker(value);
	}

	/** Planned speakers for the next send, from mode, one-time choice and active path. */
	get groupPlan(): string[] {
		const state = chatStore.currentChatState;
		if (!state) return [];
		return planGroupSpeakers(state.chat, state.activePath, this.groupChoice);
	}

	/** Select who answers next (`'round'` for the whole cast) or clear with null. */
	chooseSpeaker(choice: string | null): void {
		const state = chatStore.currentChatState;
		if (!choice || !state || !isGroupChat(state.chat)) {
			this.choice = null;
			return;
		}
		if (choice !== 'round' && !groupMemberById(state.chat, choice)) {
			this.choice = null;
			return;
		}
		this.choice = {
			chatId: state.chat.id,
			leafId: state.chat.activeLeafId ?? null,
			viewRevision: chatStore.viewRevision,
			value: choice
		};
	}

	private clearGroupChoice(): void {
		this.choice = null;
	}

	/** Keep a one-time choice across our own append on the same branch; switching branch or
	 *  chat still expires it through the leaf/view checks above. */
	private keepChoiceAtLeaf(chatId: string, value: string | null, newLeafId: string): void {
		if (!value) return;
		const state = chatStore.currentChatState;
		if (!state || state.chat.id !== chatId || !isGroupChat(state.chat)) return;
		this.choice = {
			chatId,
			leafId: newLeafId,
			viewRevision: chatStore.viewRevision,
			value
		};
	}

	private withSpeaker(context: PromptBuildContext, speakerCharacterId?: string): PromptBuildContext {
		if (speakerCharacterId) context.speakerCharacterId = speakerCharacterId;
		return context;
	}

	/**
	 * Put a missing original group speaker back into the cast when its card still exists.
	 * Returns false when the card is gone or the member is already present, so callers can
	 * keep reporting the real blocker instead of silently substituting another figure.
	 */
	async readdGroupSpeaker(chatId: string, characterId: string): Promise<boolean> {
		const chat = await db.getChat(chatId);
		if (!chat || !isGroupChat(chat)) return false;
		if (groupMemberById(chat, characterId)) return true;
		const entry = (await db.getLibraryEntry(characterId)) as { type?: string } | null;
		if (!entry || entry.type !== 'character') return false;
		const members = orderedGroupMembers(chat).map((member) => ({
			characterId: member.characterId,
			characterVersionId: member.characterVersionId,
			muted: member.muted
		}));
		members.push({ characterId, characterVersionId: null, muted: false });
		await chatStore.updateGroup(chat.id, chat.groupRev ?? 0, chat.groupMode ?? 'rotate', members);
		return true;
	}

	/**
	 * Before a retry/continue reuses an original group speaker who left the cast, ask
	 * explicitly. Returns null when consent was declined or no host could ask, so the caller
	 * aborts without touching the group or history or calling a model. A missing card returns
	 * the chat unchanged and lets assertGroupSpeakerReady report that blocker.
	 */
	private async restoreOriginalGroupSpeaker(
		chat: Chat,
		characterId: string,
		speakerName?: string | null
	): Promise<Chat | null> {
		if (groupMemberById(chat, characterId)) return chat;
		const entry = (await db.getLibraryEntry(characterId)) as
			| { type?: string; identity?: { name?: string } }
			| null;
		if (!entry || entry.type !== 'character') return chat;
		const label =
			speakerName?.trim() || entry.identity?.name?.trim() || 'This character';
		const approved = await groupSpeakerPicker.requestReadd({
			chatId: chat.id,
			characterId,
			label
		});
		if (!approved) return null;
		if (!(await this.readdGroupSpeaker(chat.id, characterId))) return chat;
		const latest = await db.getChat(chat.id);
		return latest && isGroupChat(latest) ? latest : chat;
	}

	/** Resolve who answers Generate for this user turn, opening the picker in Manual mode. */
	async chooseSpeakerForMessage(messageId: string): Promise<string | null> {
		if (this.isProcessing) return null;
		const state = chatStore.currentChatState;
		if (!state) return null;
		const freshChat = await db.getChat(state.chat.id);
		if (!freshChat || !isGroupChat(freshChat)) return null;
		const freshMessages = await chatStore.freshMessages(freshChat.id);
		const path = findActivePath(freshMessages, messageId);
		if (path.length === 0) return null;
		const plan = planGroupSpeakers(freshChat, path, this.groupChoice);
		if (plan[0]) return plan[0];
		const picked = await this.chooseExplicitSpeaker(freshChat, 'generate');
		if (!picked.characterId) {
			if (!picked.cancelled) {
				toastStore.warning('Choose which character should answer first.');
			}
			return null;
		}
		return picked.characterId;
	}

	/** Refuse generation when a card, version binding or membership is missing. */
	private async assertGroupSpeakerReady(chat: Chat, characterId: string): Promise<GroupMember> {
		const member = groupMemberById(chat, characterId);
		if (!member) {
			throw new Error('That character is no longer in this group. Open Manage group to repair the cast.');
		}
		const entry = (await db.getLibraryEntry(characterId)) as { type?: string } | null;
		if (!entry || entry.type !== 'character') {
			throw new Error(
				`The character card for ${member.label} is missing. Open Manage group to repair the cast.`
			);
		}
		if (member.characterVersionId) {
			const version = await db.getCharacterVersion(member.characterVersionId);
			if (!version || version.entryId !== characterId) {
				throw new Error(
					`The pinned version for ${member.label} is invalid. Open Manage group to repair the cast.`
				);
			}
		} else {
			const versions = await db.getAllCharacterVersions();
			if (versions.some((version) => version.entryId === characterId)) {
				throw new Error(
					`${member.label} has no pinned character version. Open Manage group to repair the cast.`
				);
			}
		}
		return member;
	}

	/** One-time member choice, else the shared picker when a dialog host is mounted. */
	private async chooseExplicitSpeaker(
		chat: Chat,
		purpose: GroupSpeakerPurpose,
		explicit?: string
	): Promise<{ characterId: string | null; usedChoice: boolean; cancelled: boolean }> {
		if (explicit) {
			const member = groupMemberById(chat, explicit);
			if (member) return { characterId: member.characterId, usedChoice: false, cancelled: false };
		}
		const choice = this.groupChoice;
		if (choice && choice !== 'round') {
			const member = groupMemberById(chat, choice);
			if (member) return { characterId: member.characterId, usedChoice: true, cancelled: false };
		}
		if (!groupSpeakerPicker.hasHost) {
			return { characterId: null, usedChoice: false, cancelled: false };
		}
		const picked = await groupSpeakerPicker.request({
			chatId: chat.id,
			purpose,
			members: orderedGroupMembers(chat)
		});
		if (!picked) return { characterId: null, usedChoice: false, cancelled: true };
		const member = groupMemberById(chat, picked);
		return {
			characterId: member?.characterId ?? null,
			usedChoice: false,
			cancelled: member === null
		};
	}

	/**
	 * Send the composer's draft as a user turn and generate the reply to it.
	 *
	 * `onCommit` is the composer's cue that the draft is no longer its to keep. With no hold
	 * on this gate that is the moment the send is asked for, so the box empties on the press
	 * as it always has; with one it is the moment the reader releases the review, so a cancel
	 * hands them back exactly what they typed, attachments included.
	 */
	async sendMessage(content: string, attachments?: MessageAttachment[], onCommit?: () => void): Promise<void> {
		if (this.isProcessing) return;
		this.isProcessing = true;
		this.stopRequested = false;
		this.roundProgress = null;
		const held = promptHoldStore.armed('send');
		let draftCommitted = false;
		const commitDraft = () => {
			if (draftCommitted) return;
			draftCommitted = true;
			onCommit?.();
		};

		try {
			const state = chatStore.currentChatState;
			if (!state) throw new Error('No active chat');
			const chat = state.chat;
			const isGroup = isGroupChat(chat);
			const expectedLeafId = chat.activeLeafId;
			const expectedGroupRev = chat.groupRev ?? 0;
			// A group send that turns out to conflict must keep the draft, so its commit
			// happens only after the row really landed; a single chat keeps its old timing.
			if (!held && !isGroup) commitDraft();

			// The turn is BUILT here and inserted further down, after the hold releases: a
			// review the reader cancels has to leave the chat exactly as they found it, and a
			// row written first would already be in the tree. The same object rides the prompt
			// and the insert, so what was reviewed and what is stored cannot be two turns.
			const draftTurn = this.buildMessageRow({
				chatId: chat.id,
				parentId: expectedLeafId,
				role: 'user',
				content,
				attachments: attachments?.length ? attachments : null
			});

			const path = expectedLeafId
				? findActivePath(await chatStore.freshMessages(chat.id), expectedLeafId)
				: [];
			const choice = isGroup ? this.groupChoice : null;
			const plan = isGroup ? planGroupSpeakers(chat, path, choice) : [];
			const sendOnly = isGroup && plan.length === 0;
			for (const characterId of plan) await this.assertGroupSpeakerReady(chat, characterId);

			let prompt: BuiltPrompt | null = null;
			if (!sendOnly) {
				prompt = await this.prepare(
					'send',
					this.withSpeaker(
						{
							chatId: chat.id,
							chatMessages: [...path, draftTurn],
							lorebookTrigger: 'normal'
						},
						isGroup ? plan[0] : undefined
					)
				);
				// Cancelled at the review: nothing has been written, and the composer still holds
				// the draft, the choice and the attachments because `onCommit` was never called.
				if (!prompt) return;
				if (!isGroup && held) commitDraft();
			}

			// The active leaf usually has no children, but after a cancelled "alternate"
			// regenerate it can, so never collide with an existing sibling index. Claimed at
			// the insert rather than at the build: a review left open must not reserve a slot.
			const userMessage: Message = {
				...draftTurn,
				siblingIndex: await db.getNextSiblingIndex(chat.id, expectedLeafId)
			};
			if (isGroup) {
				await db.appendGroupMessage(userMessage, expectedLeafId, expectedGroupRev);
				if (userMessage.role === 'user') {
					chatCastStore.setPersonaForChat(chat.id, userMessage.personaId);
				}
				this.clearGroupChoice();
				commitDraft();
			} else {
				await this.persistMessageRow(userMessage);
				await this.updateSingleChatPointers(state.chat, userMessage.id);
			}

			await chatStore.refreshChat(chat.id);

			if (sendOnly || !prompt) return;
			if (!isGroup) {
				// Generate LLM response from the prompt the review released.
				await this.generateResponse(chat.id, userMessage.id, prompt);
				return;
			}
			if (plan.length === 1) {
				await this.generateResponse(chat.id, userMessage.id, prompt, 'chat', {
					speakerCharacterId: plan[0],
					expectedGroupRev
				});
				return;
			}
			await this.runGroupRound(chat.id, plan, userMessage.id, prompt, expectedGroupRev);
		} catch (error) {
			if (error instanceof Error && error.name !== 'AbortError') {
				toastStore.failed('generate the reply', error);
			}
		} finally {
			this.isProcessing = false;
			this.stopRequested = false;
			this.roundProgress = null;
		}
	}

	/** Point a single-character chat's root/leaf at a freshly inserted turn. */
	private async updateSingleChatPointers(chat: Chat, messageId: string): Promise<void> {
		if (!chat.rootMessageId) {
			await db.updateChat(
				{
					id: chat.id,
					rootMessageId: messageId,
					activeLeafId: messageId
				},
				{ touchUpdatedAt: true }
			);
		} else {
			await db.updateChatActiveLeaf(chat.id, messageId, { touchUpdatedAt: true });
		}
	}

	/**
	 * Run a group round serially: each answer is committed, the tree reloaded, the next
	 * prompt rebuilt (with its own review pass) and sent only if branch, cast revision and
	 * connection are still the same. Stop ends the whole round, including between calls.
	 */
	private async runGroupRound(
		chatId: string,
		speakers: string[],
		parentId: string,
		firstPrompt: BuiltPrompt,
		expectedGroupRev: number
	): Promise<void> {
		let currentLeaf = parentId;
		let built: BuiltPrompt | null = firstPrompt;
		try {
			for (let index = 0; index < speakers.length; index += 1) {
				if (this.stopRequested) break;
				const speakerId = speakers[index];
				const chatNow = await db.getChat(chatId);
				if (!chatNow || !isGroupChat(chatNow)) break;
				if ((chatNow.groupRev ?? 0) !== expectedGroupRev) break;
				if ((chatNow.activeLeafId ?? null) !== currentLeaf) break;
				const member = await this.assertGroupSpeakerReady(chatNow, speakerId);
				if (this.stopRequested) break;
				if (index > 0) {
					const messages = await chatStore.freshMessages(chatId);
					const path = findActivePath(messages, currentLeaf);
					built = await this.prepare(
						'send',
						this.withSpeaker({ chatId, chatMessages: path, lorebookTrigger: 'normal' }, speakerId)
					);
					if (!built || this.stopRequested) break;
				}
				if (!built) break;
				this.roundProgress = `${member.label} · ${index + 1}/${speakers.length}`;
				const outcome = await this.generateResponseOutcome(chatId, currentLeaf, built, 'chat', {
					speakerCharacterId: speakerId,
					expectedGroupRev
				});
				this.roundProgress = null;
				if (!outcome.messageId) break;
				// A stopped partial answer may still have stored a row; the round ends either way.
				if (outcome.cancelled || outcome.aborted || outcome.reattached) break;
				const after = await db.getChat(chatId);
				if (
					!after ||
					!isGroupChat(after) ||
					(after.groupRev ?? 0) !== expectedGroupRev ||
					(after.activeLeafId ?? null) !== outcome.messageId
				) {
					break;
				}
				currentLeaf = outcome.messageId;
				built = null;
			}
		} finally {
			this.roundProgress = null;
		}
	}

	/** A group replacement may delete the old turn only when the new answer fully succeeded
	 *  AND landed on the branch the action started on. A stopped/partial answer, a failed
	 *  call, or a commit written behind a branch switch leaves the old turn and its branch
	 *  untouched. */
	private async groupReplacementLanded(
		chatId: string,
		outcome: GenerationOutcome | null
	): Promise<boolean> {
		if (!outcome?.messageId || outcome.cancelled || outcome.aborted) return false;
		const after = await db.getChat(chatId);
		return after?.activeLeafId === outcome.messageId;
	}

	/** Generate an assistant reply under `parentId` from a prompt `prepare` has already built
	 *  and cleared, so nothing here has to ask whether it may run. Resolves to the new
	 *  message's id, or to null when nothing was streamed to keep (no message is created). A
	 *  stop mid-stream still persists what streamed, so it returns an id like any other
	 *  reply. Other failures throw. `source` only labels the request in the prompt debug panel. */
	async generateResponse(
		chatId: string,
		parentId: string,
		prompt: BuiltPrompt,
		source: 'chat' | 'rewrite' = 'chat',
		options: {
			speakerCharacterId?: string;
			expectedGroupRev?: number;
			expectedLeafId?: string | null;
		} = {}
	): Promise<string | null> {
		const outcome = await this.generateResponseOutcome(chatId, parentId, prompt, source, options);
		return outcome.messageId;
	}

	private async generateResponseOutcome(
		chatId: string,
		parentId: string,
		prompt: BuiltPrompt,
		source: 'chat' | 'rewrite' = 'chat',
		options: {
			speakerCharacterId?: string;
			expectedGroupRev?: number;
			expectedLeafId?: string | null;
		} = {}
	): Promise<GenerationOutcome> {
		const { messages, target: callTarget, lorebook, oneShotSteering } = prompt;
		this.abortController = new AbortController();
		chatStore.startStream(
			chatId,
			options.speakerCharacterId ? { speakerCharacterId: options.speakerCharacterId } : {}
		);

		try {
			// The turn is written by the SERVER, from this placement, the moment the model
			// stops: the generation outlives this page, and a phone whose tab is discarded
			// mid-reply would otherwise have nowhere to put the answer it paid for. The leaf
			// is named as it stands now, so a commit that lands after the reader walked to
			// another branch leaves them where they are (architecture/chat-sessions.md).
			const commit: import('$shared/generation').GenerationCommit = {
				chatId,
				parentId,
				expectedLeafId: options.expectedLeafId !== undefined ? options.expectedLeafId : parentId,
				claimsRoot: false,
				lorebook,
				spendSteeringIds: oneShotSteering.map((note) => note.id)
			};
			if (options.speakerCharacterId) commit.speakerCharacterId = options.speakerCharacterId;
			if (options.expectedGroupRev !== undefined) commit.expectedGroupRev = options.expectedGroupRev;
			const result = await llmService.complete(callTarget, {
				messages,
				source,
				onToken: (token) => {
					chatStore.appendStreamingContent(token);
				},
				onThinkingToken: (token) => {
					chatStore.appendStreamingThinking(token);
				},
				signal: this.abortController.signal,
				commit
			});

			// The wait is over and the reader was not the one who ended it, so this is the
			// moment worth a sound. Cancelled is the one ending that stays silent: they were
			// already here, their finger was on the button.
			const cancelled = result.finishReason === 'cancelled';
			if (!cancelled) notifySound('reply-done');

			// A stop mid-stream comes back as a normal result carrying everything that
			// streamed before it, and that text is persisted as the turn like any other
			// reply. The user watched it arrive and stopped because they had enough.
			// Only a stop before the first token has nothing to keep, which the commit
			// refuses on the same rule and reports back as no row at all.
			if (!result.committedMessageId) {
				return { messageId: null, cancelled, aborted: false, reattached: !!result.reattached };
			}

			// Teach the per-model token calibration from the provider's real prompt_tokens.
			tokenCalibration.record(result.model, countMessages(messages, result.model), result.usage.promptTokens);

			await chatStore.refreshChat(chatId);

			// The notes themselves were spent inside the commit, so nothing here can leave
			// guidance armed to apply itself twice. What is left is the chat's own reuse
			// list, which is per-chat state the server deliberately does not author.
			await chatStore.pushSteeringHistory(chatId, spentSteeringTexts(oneShotSteering, result));

			// Fire the memory sidecar in background (don't await).
			this.triggerMemoryMaintenance(chatId);
			return {
				messageId: result.committedMessageId,
				cancelled,
				aborted: false,
				reattached: !!result.reattached
			};
		} catch (error) {
			if (error instanceof Error && error.name === 'AbortError') {
				// A stop the server never answered (dead socket, or it aborted before the
				// stream opened): nothing streamed, nothing to keep.
				return { messageId: null, cancelled: true, aborted: true, reattached: false };
			}
			notifySound('failed');
			// The turn is the server's to write, so a break on this side says nothing about
			// whether one landed: a generation that finished before the connection was lost
			// is already in the chat. Re-read before surfacing the failure, or the reply sits
			// there unseen until something else happens to refresh.
			await this.refreshAfterFailure(chatId);
			throw error;
		} finally {
			chatStore.endStream();
			this.abortController = null;
		}
	}

	async editMessage(
		messageId: string,
		newContent: string,
		action: EditAction,
		opts: { minor?: boolean } = {}
	): Promise<void> {
		if (this.warnIfBusy()) return;
		const state = chatStore.currentChatState;
		if (!state) throw new Error('No active chat');

		// Look the message up across the whole tree, not just the active path, so the story map
		// can edit off-path branch nodes too. The chat only ever passes active-path ids, so its
		// behaviour is unchanged (same object, same code path). `save_only` leaves the active leaf
		// alone; `create_branch` moves it onto the fork it just wrote, exactly as in chat.
		const message = state.allMessages.find((m) => m.id === messageId);
		if (!message) throw new Error('Message not found');

		// An in-place rewrite keeps the id, so the summary covering it now describes text that
		// is gone. Coverage resolution catches that on its own (the row's `edited_at` outdates
		// the episode), but the toast has to be truthful in the same tick, so the rewrite is
		// handed over explicitly. Gated on the per-chat flag alone (not the app-wide engine
		// switch), so stored memory never goes stale during an off period. create_branch is
		// exempt: the clone is a new id, and the original's summary stays valid for it. So is a
		// MINOR edit: the user has asserted the turn still says the same thing, so the write
		// leaves `edited_at` alone and nothing here may drop the summary either. It is their
		// assertion, not ours: a typo and a retcon are the same two strings to us.
		const rewritesArchived = action !== 'create_branch' && !opts.minor && memoryStore.enabled;
		// The same staleness question, asked of the character's face. Same exemption for a
		// MINOR save, and off by default because a re-read is a second call on a turn the
		// user already paid for.
		const rereadsSprite =
			action !== 'create_branch' && !opts.minor && featurePromptsStore.spritesRereadOnEdit;

		this.isProcessing = true;
		try {
			switch (action) {
				case 'save_only':
					await db.updateMessageContent(messageId, newContent, { minor: opts.minor });
					await db.touchChatActivity(state.chat.id);
					if (rewritesArchived) await this.invalidateMemoryFor(state.chat.id, messageId);
					if (rereadsSprite) await this.invalidateSpriteFor(messageId);
					break;

				case 'create_branch': {
					const nextSiblingIndex = await db.getNextSiblingIndex(state.chat.id, message.parentId);
					const newMessage = await this.createMessage({
						chatId: state.chat.id,
						parentId: message.parentId,
						role: message.role,
						content: newContent,
						personaId: message.personaId,
						speakerCharacterId: message.speakerCharacterId ?? null,
						speakerName: message.speakerName ?? null,
						attachments: message.attachments,
						siblingIndex: nextSiblingIndex
					});

					// The fork becomes the branch being read, and nothing is generated: the user
					// asked for a fork, not for a turn. On a user branch that leaves the new turn
					// as the leaf, so Generate is right there when they want it: deliberate
					// breathing room instead of a call they never asked to spend.
					await db.updateChatActiveLeaf(state.chat.id, newMessage.id, { touchUpdatedAt: true });
					break;
				}
			}

			await chatStore.refreshCurrentChat();
		} catch (error) {
			if (error instanceof Error && error.name !== 'AbortError') {
				toastStore.failed('save the edit', error);
			}
			await chatStore.refreshCurrentChat();
		} finally {
			this.isProcessing = false;
		}
	}

	/** Drop the summary covering a rewritten turn, before this call returns, so the toast is
	 *  truthful. Failures are surfaced but never block the edit: the content is saved. */
	private async invalidateMemoryFor(chatId: string, messageId: string): Promise<void> {
		try {
			const dropped = await memoryStore.invalidateMessage(chatId, messageId);
			if (dropped) toastStore.info("This turn's summary was discarded. It will be re-read on the next pass.");
		} catch (e) {
			console.error('[memory] invalidate after archived edit failed:', e);
			toastStore.failed('update memory for this edit', e);
		}
	}

	/** Drop the sprite reading over a rewritten turn so the engine reads it again. Never
	 *  blocks the edit: the content is saved either way, and a face is presentation. */
	private async invalidateSpriteFor(messageId: string): Promise<void> {
		try {
			await spriteStore.invalidateMessage(messageId);
		} catch (e) {
			console.error('[sprites] invalidate after edit failed:', e);
			toastStore.failed('re-read the sprite for this turn', e);
		}
	}

	async deleteMessage(messageId: string, action: DeleteAction): Promise<void> {
		if (this.warnIfBusy()) return;
		const state = chatStore.currentChatState;
		if (!state) throw new Error('No active chat');

		// Tree-wide lookup so the story map can prune off-path branches. The active-leaf
		// navigation below is gated on whether the deletion actually touches the branch we're
		// viewing, so pruning an off-path branch never yanks the current view. The chat only
		// deletes active-path messages, so it keeps its exact prior behaviour.
		const message = state.allMessages.find((m) => m.id === messageId);
		if (!message) throw new Error('Message not found');

		this.isProcessing = true;
		try {
			if (action === 'this_only') {
				// Splice: only this row goes; its children re-parent to its parent and every
				// subtree below survives.
				const allMessages = await chatStore.freshMessages(state.chat.id);
				const children = allMessages
					.filter((m) => m.parentId === messageId)
					.sort((a, b) => a.siblingIndex - b.siblingIndex);
				const isActiveLeaf = state.chat.activeLeafId === messageId;

				// Re-parent children to this message's parent, then delete just this message
				await db.deleteMessageOnly(messageId);
				const after = await chatStore.freshMessages(state.chat.id);

				// If we deleted the root, update to new root (first surviving parentless row)
				if (state.chat.rootMessageId === messageId) {
					const newRoot = after
						.filter((m) => m.parentId === null)
						.sort((a, b) => a.siblingIndex - b.siblingIndex)[0];
					await db.updateChat({
						id: state.chat.id,
						rootMessageId: newRoot?.id ?? null
					});
				}

				// The view needs re-homing ONLY when the deleted turn was the leaf itself. A
				// mid-path splice leaves the leaf alive (the path simply re-forms around the
				// removed turn) and an off-path prune never touches the view, so in both
				// cases the user stays exactly where they were reading.
				let newLeafId = state.chat.activeLeafId;
				if (isActiveLeaf) {
					// Land on the nearest sibling branch, preferring a same-role variant when
					// one exists (continuity) and taking any fork otherwise; else follow the
					// re-parented children, else fall back to the parent.
					const pool = allMessages
						.filter((m) => m.parentId === message.parentId && m.id !== messageId)
						.sort((a, b) => a.siblingIndex - b.siblingIndex);
					const sameRole = pool.filter((m) => m.role === message.role);
					const candidates = sameRole.length > 0 ? sameRole : pool;
					if (candidates.length > 0) {
						const deletedIndex = message.siblingIndex ?? 0;
						const nextSibling = candidates.find((s) => s.siblingIndex > deletedIndex);
						const prevSibling = [...candidates].reverse().find((s) => s.siblingIndex < deletedIndex);
						const targetSibling = nextSibling ?? prevSibling ?? candidates[0];
						newLeafId = findDeepestLeafFromNode(after, targetSibling.id);
					} else if (children.length > 0) {
						newLeafId = findDeepestLeafFromNode(after, children[0].id);
					} else {
						newLeafId = message.parentId;
					}
					await db.updateChatActiveLeaf(state.chat.id, newLeafId, { touchUpdatedAt: true });
				} else {
					await db.touchChatActivity(state.chat.id);
				}

				// Splice honesty: re-parented children that ended up off the viewed path are
				// easy to mistake for deleted, so say where they went instead of going silent.
				if (children.length > 0) {
					const onPath = newLeafId ? new Set(findActivePath(after, newLeafId).map((m) => m.id)) : new Set<string>();
					if (!children.some((c) => onPath.has(c.id))) {
						toastStore.info(
							children.length === 1
								? 'The reply below was kept. It now follows the previous turn as its own branch, reachable by swiping there or from the story map.'
								: 'The replies below were kept. They now follow the previous turn as their own branches, reachable by swiping there or from the story map.'
						);
					}
				}
			} else {
				// Delete message and all descendants
				const parentId = message.parentId;

				// Remaining sibling branches before deletion: prefer a same-role variant
				// for continuity, else any fork (all branches are navigable now).
				const allMessages = await chatStore.freshMessages(state.chat.id);
				const pool = allMessages
					.filter((m) => m.parentId === parentId && m.id !== messageId)
					.sort((a, b) => a.siblingIndex - b.siblingIndex);
				const sameRole = pool.filter((m) => m.role === message.role);
				const siblings = sameRole.length > 0 ? sameRole : pool;

				// Only re-home the active leaf if the branch we're deleting is the one we're viewing.
				// An off-path prune (from the story map) leaves the current view untouched.
				const isInActivePath = state.chat.activeLeafId
					? findActivePath(allMessages, state.chat.activeLeafId).some((m) => m.id === messageId)
					: false;

				// The confirm dialog already stated the blast radius. This is final: rows
				// and their attachment files go together.
				await db.deleteMessageAndDescendants(messageId);

				if (isInActivePath) {
					// Navigate to a remaining sibling if one exists, otherwise go to parent
					let newLeafId: string | null;
					if (siblings.length > 0) {
						// Find the sibling closest to the deleted one's position
						const deletedIndex = message.siblingIndex ?? 0;
						const nextSibling = siblings.find((s) => s.siblingIndex > deletedIndex);
						const prevSibling = [...siblings].reverse().find((s) => s.siblingIndex < deletedIndex);
						const targetSibling = nextSibling ?? prevSibling ?? siblings[0];

						const messagesAfterDelete = await chatStore.freshMessages(state.chat.id);
						newLeafId = findDeepestLeafFromNode(messagesAfterDelete, targetSibling.id);

						// Verify the sibling still exists
						if (!messagesAfterDelete.some((m) => m.id === targetSibling.id)) {
							newLeafId = parentId;
						}
					} else {
						newLeafId = parentId;
					}

					await db.updateChatActiveLeaf(state.chat.id, newLeafId, { touchUpdatedAt: true });
				} else {
					// Off-path prune: keep the active leaf where it is, just bump activity.
					await db.touchChatActivity(state.chat.id);
				}

				// If we deleted the root, find a surviving root sibling
				if (state.chat.rootMessageId === messageId) {
					const remaining = await chatStore.freshMessages(state.chat.id);
					const newRoot = remaining
						.filter((m) => m.parentId === null)
						.sort((a, b) => a.siblingIndex - b.siblingIndex)[0];
					await db.updateChat({
						id: state.chat.id,
						rootMessageId: newRoot?.id ?? null
					});
				}
			}

			// A canon marker inside the removed subtree would dangle silently, so retreat it.
			await this.repairCanon(state.chat.id, state.allMessages);
			await chatStore.refreshCurrentChat();
		} finally {
			this.isProcessing = false;
		}
	}

	/**
	 * After a structural delete, a canonLeafId pointing at a removed message would dangle
	 * forever (the gold spine silently vanishes from the story map). Retreat it to its
	 * nearest surviving ancestor (the canonical prefix that still exists) or clear it.
	 */
	private async repairCanon(chatId: string, preMessages: Message[]): Promise<void> {
		const chat = await db.getChat(chatId);
		if (!chat?.canonLeafId) return;
		const post = await chatStore.freshMessages(chatId);
		const alive = new Set(post.map((m) => m.id));
		if (alive.has(chat.canonLeafId)) return;
		const byId = new Map(preMessages.map((m) => [m.id, m]));
		let cur = byId.get(chat.canonLeafId)?.parentId ?? null;
		while (cur && !alive.has(cur)) cur = byId.get(cur)?.parentId ?? null;
		await db.updateChat({ id: chatId, canonLeafId: cur }, { touchUpdatedAt: false });
	}

	/** The turn a jump wants brought into view, set beside a navigation and claimed by the
	 *  transcript, which scrolls to it, marks it briefly and clears this back to null.
	 *  Navigating reaches a BRANCH, by its deepest leaf, which is rarely the turn the user
	 *  picked. Without naming it they arrive in another timeline at whatever scroll offset
	 *  the previous one had, with nothing on screen saying where the turn they chose went. */
	revealTargetId = $state<string | null>(null);

	/** The turn whose editor should open in Branch mode, set by `/branch` and claimed by the
	 *  transcript row, which opens its editor and clears this back to null. Same one-shot
	 *  idiom as `revealTargetId`, and for the same reason: the editor is the row's own state,
	 *  so the composer can only ask for it, never reach in and set it. */
	branchTargetId = $state<string | null>(null);

	/** Point the transcript at a turn from anywhere else in the app (the assistant's timeline
	 *  rows and approval cards; the story map sets `revealTargetId` directly, since it has
	 *  already navigated). The branch switch happens only when the turn is OFF the path being
	 *  read: navigating to one already on it re-homes the leaf onto whatever hangs deepest
	 *  below it, which is a different timeline. Everything after that is the transcript's:
	 *  it loads the turn back into the window if it sits behind it, then plays the flash. */
	async revealMessage(messageId: string): Promise<void> {
		const onPath = chatStore.currentChatState?.activePath.some((m) => m.id === messageId) ?? false;
		if (!onPath) {
			try {
				await this.navigateToBranch(messageId);
			} catch {
				/* not in this chat / not navigable, best effort */
			}
		}
		this.revealTargetId = messageId;
	}

	async navigateToBranch(messageId: string): Promise<void> {
		if (this.warnIfBusy()) return;
		const state = chatStore.currentChatState;
		if (!state) throw new Error('No active chat');

		// Find the deepest leaf starting from this message
		const messages = await chatStore.freshMessages(state.chat.id);

		// Validate message exists (might be stale reference from UI race condition)
		const messageExists = messages.some((m) => m.id === messageId);
		if (!messageExists) {
			// Message was deleted, just refresh to sync UI
			await chatStore.refreshCurrentChat();
			return;
		}

		const leafId = findDeepestLeafFromNode(messages, messageId);

		await db.updateChatActiveLeaf(state.chat.id, leafId, { touchUpdatedAt: false });
		await chatStore.refreshCurrentChat();
	}

	/** Name (or clear, with null) the branch a message heads: story-map metadata only.
	 *  Never touches content or edited_at, and doesn't reorder the chat. */
	async setBranchLabel(messageId: string, label: BranchLabel | null): Promise<void> {
		await db.updateMessageBranchLabel(messageId, label);
		await chatStore.refreshCurrentChat();
	}

	/** Re-attribute every user turn in a chat to `personaId` (or clear with null so they
	 *  read as a plain "You"). A deliberate after-the-fact rebind for imported/legacy chats
	 *  whose user messages carry no persona, distinct from the per-message lock at send time. */
	async setChatPersona(chatId: string, personaId: string | null): Promise<void> {
		await db.setChatUserPersona(chatId, personaId);
		await chatStore.refreshCurrentChat();
	}

	async navigateToSibling(messageId: string, direction: 'prev' | 'next'): Promise<void> {
		if (this.warnIfBusy()) return;
		const state = chatStore.currentChatState;
		if (!state) throw new Error('No active chat');

		// Fetch fresh data to avoid stale reference issues
		const messages = await chatStore.freshMessages(state.chat.id);
		const message = messages.find((m) => m.id === messageId);

		if (!message) {
			// Message was deleted, just refresh
			await chatStore.refreshCurrentChat();
			return;
		}

		// Fresh siblings, every role: the arrows walk all branches at this point, forks
		// included, mirroring findSiblings/the story map (see architecture/chat-sessions.md).
		const siblings = messages
			.filter((m) => m.parentId === message.parentId)
			.sort((a, b) => a.siblingIndex - b.siblingIndex);

		const currentIndex = siblings.findIndex((m) => m.id === messageId);
		const targetIndex = direction === 'prev' ? currentIndex - 1 : currentIndex + 1;
		const targetSibling = siblings[targetIndex];

		if (!targetSibling) {
			// No sibling in that direction, just refresh
			await chatStore.refreshCurrentChat();
			return;
		}

		const leafId = findDeepestLeafFromNode(messages, targetSibling.id);
		await db.updateChatActiveLeaf(state.chat.id, leafId, { touchUpdatedAt: false });
		await chatStore.refreshCurrentChat();
	}

	/** With a note, the reply is rewritten to it instead of rolled again. A blank note is a plain
	 *  retry, so an empty composer box and a bare `/retry` need no case of their own. */
	async retryMessageResponse(
		messageId: string,
		action: RegenerateAction = 'replace',
		note?: string,
		options: { speakerCharacterId?: string } = {}
	): Promise<void> {
		if (this.isProcessing) return;
		this.isProcessing = true;
		this.stopRequested = false;
		this.roundProgress = null;
		const rewriteNote = note?.trim() || null;

		try {
			const state = chatStore.currentChatState;
			if (!state || state.activePath.length === 0) return;

			const message = state.activePath.find((m) => m.id === messageId);
			if (!message) throw new Error('Message not found in active path');
			if (rewriteNote && message.role !== 'assistant') {
				throw new Error('This turn is yours, and only a reply can be rewritten');
			}
			const isGroup = isGroupChat(state.chat);

			if (message.role === 'assistant') {
				const parentId = message.parentId;
				if (!parentId) {
					throw new Error('Cannot regenerate: assistant message has no parent');
				}
				let speakerCharacterId: string | undefined;
				let expectedGroupRev: number | undefined;
				if (isGroup) {
					let freshChat = await db.getChat(state.chat.id);
					if (!freshChat || !isGroupChat(freshChat)) throw new Error('This group no longer exists.');
					speakerCharacterId = message.speakerCharacterId ?? undefined;
					if (!speakerCharacterId) {
						const plan = planGroupSpeakers(freshChat, state.activePath, this.groupChoice);
						speakerCharacterId = plan[0] ?? undefined;
					}
					if (!speakerCharacterId) {
						toastStore.warning('This reply has no character in the group. Choose one with Manage group.');
						return;
					}
					const restored = await this.restoreOriginalGroupSpeaker(
						freshChat,
						speakerCharacterId,
						message.speakerName
					);
					if (!restored) return;
					freshChat = restored;
					await this.assertGroupSpeakerReady(freshChat, speakerCharacterId);
					expectedGroupRev = freshChat.groupRev ?? 0;
				}
				// Before the leaf moves, so a review left open or cancelled never takes the
				// reply off the reader's screen while they are deciding about it. The path to
				// the parent is what a retry sends either way: the turn being re-rolled hangs
				// below it and was never in its own prompt.
				const prompt = rewriteNote
					? await this.prepareRewrite(
							state.chat.id,
							message.id,
							parentId,
							rewriteNote,
							speakerCharacterId
						)
					: await this.prepareFromLeaf(
							'regenerate',
							state.chat.id,
							parentId,
							'swipe',
							speakerCharacterId
						);
				if (!prompt) return;
				if (isGroup && speakerCharacterId) {
					const latestChat = await db.getChat(state.chat.id);
					if (!latestChat || !isGroupChat(latestChat)) throw new Error('This group no longer exists.');
					if ((latestChat.groupRev ?? 0) !== expectedGroupRev) {
						throw new Error('The group changed while preparing this reply. Reload and try again.');
					}
					await this.assertGroupSpeakerReady(latestChat, speakerCharacterId);
				}

				const prevLeafId = state.chat.activeLeafId;

				// Both actions generate a SIBLING first and differ only in what happens after.
				// 'replace' deleting up front is what a generation that outlives its page made
				// unsafe: the server refuses a second committing turn for a chat that already
				// has one running, and a refusal arriving after the delete leaves the reader
				// with neither the old reply nor a new one. Nothing is thrown away until there
				// is something to throw it away for.
				// Single chats keep the historical leaf retarget. A group keeps the original
				// expectedLeafId in its commit instead: moving or restoring the leaf here would
				// overwrite a branch the reader switched to while the review was open.
				if (!isGroup) {
					await db.updateChatActiveLeaf(state.chat.id, parentId, { touchUpdatedAt: action === 'replace' });
					await chatStore.refreshCurrentChat();
				}
				let newId: string | null = null;
				let outcome: GenerationOutcome | null = null;
				try {
					if (isGroup && speakerCharacterId) {
						outcome = await this.generateResponseOutcome(
							state.chat.id,
							parentId,
							prompt,
							rewriteNote ? 'rewrite' : 'chat',
							{ speakerCharacterId, expectedGroupRev, expectedLeafId: prevLeafId }
						);
						newId = outcome.messageId;
					} else {
						newId = await this.generateResponse(
							state.chat.id,
							parentId,
							prompt,
							rewriteNote ? 'rewrite' : 'chat'
						);
					}
					if (action === 'replace' && newId && (!isGroup || (await this.groupReplacementLanded(state.chat.id, outcome)))) {
						const preDelete = await chatStore.freshMessages(state.chat.id);
						await db.deleteMessageAndDescendants(message.id);
						await this.repairCanon(state.chat.id, preDelete);
					}
				} finally {
					// Aborted or failed: don't strand the view on the bare parent (the reply the
					// user was reading would just vanish). Either action restores that exact
					// reply, since nothing has been deleted by this point.
					if (!isGroup && !newId) {
						const restoreId =
							prevLeafId ?? findDeepestLeafFromNode(await chatStore.freshMessages(state.chat.id), parentId);
						await db.updateChatActiveLeaf(state.chat.id, restoreId, { touchUpdatedAt: false });
					}
					await chatStore.refreshCurrentChat();
				}
				return;
			}

			if (message.role === 'user') {
				let speakerId: string | undefined = options.speakerCharacterId;
				let expectedGroupRev: number | undefined;
				if (isGroup) {
					const freshChat = await db.getChat(state.chat.id);
					if (!freshChat || !isGroupChat(freshChat)) throw new Error('This group no longer exists.');
					if (!speakerId) {
						const freshMessages = await chatStore.freshMessages(state.chat.id);
						const pathToMessage = findActivePath(freshMessages, message.id);
						const plan = planGroupSpeakers(freshChat, pathToMessage, this.groupChoice);
						speakerId = plan[0];
					}
					if (!speakerId) {
						const picked = await this.chooseExplicitSpeaker(freshChat, 'generate');
						if (!picked.characterId) {
							if (!picked.cancelled) {
								toastStore.warning('Choose which character should answer first.');
							}
							return;
						}
						speakerId = picked.characterId;
					}
					await this.assertGroupSpeakerReady(freshChat, speakerId);
					expectedGroupRev = freshChat.groupRev ?? 0;
				}
				// Re-roll the AI's answer to THIS turn: the user message is never cloned (that's
				// what the Branch action does). Mirrors the assistant path: replace nukes the replies
				// below and regenerates one; alternate keeps them and adds a swipeable assistant sibling.
				const prompt = await this.prepareFromLeaf(
					'regenerate',
					state.chat.id,
					message.id,
					'swipe',
					speakerId
				);
				if (!prompt) return;
				if (isGroup && speakerId) {
					const latestChat = await db.getChat(state.chat.id);
					if (!latestChat || !isGroupChat(latestChat)) throw new Error('This group no longer exists.');
					if ((latestChat.groupRev ?? 0) !== expectedGroupRev) {
						throw new Error('The group changed while preparing this reply. Reload and try again.');
					}
					await this.assertGroupSpeakerReady(latestChat, speakerId);
				}

				const prevLeafId = state.chat.activeLeafId;
				// Delete-after, exactly as above: a refused generation must not leave the reader
				// holding neither the replies it deleted nor a new one. Groups keep the loaded
				// leaf as the commit's expectedLeafId and never force the pointer to this user
				// turn, so a branch switch made during review is not overwritten.
				if (!isGroup) {
					await db.updateChatActiveLeaf(state.chat.id, message.id, { touchUpdatedAt: action === 'replace' });
					await chatStore.refreshCurrentChat();
				}
				let newId: string | null = null;
				let outcome: GenerationOutcome | null = null;
				try {
					if (isGroup && speakerId) {
						outcome = await this.generateResponseOutcome(state.chat.id, message.id, prompt, 'chat', {
							speakerCharacterId: speakerId,
							expectedGroupRev,
							expectedLeafId: prevLeafId
						});
						newId = outcome.messageId;
					} else {
						newId = await this.generateResponse(state.chat.id, message.id, prompt, 'chat');
					}
					if (action === 'replace' && newId && (!isGroup || (await this.groupReplacementLanded(state.chat.id, outcome)))) {
						const preDelete = await chatStore.freshMessages(state.chat.id);
						const newReply = preDelete.find((m) => m.id === newId);
						const newSpeaker = newReply?.speakerCharacterId ?? speakerId;
						// Everything under the user turn EXCEPT the reply just written for it.
						for (const child of preDelete.filter((m) => m.parentId === message.id && m.id !== newId)) {
							// In a group a different speaker is an alternative branch, not a replacement.
							if (isGroup && child.speakerCharacterId !== newSpeaker) continue;
							await db.deleteMessageAndDescendants(child.id);
						}
						await this.repairCanon(state.chat.id, preDelete);
					}
				} finally {
					// Nothing has been deleted when the generation produced no row, so the reply
					// the user was reading is still there to go back to.
					if (!isGroup && !newId && prevLeafId && prevLeafId !== message.id) {
						await db.updateChatActiveLeaf(state.chat.id, prevLeafId, { touchUpdatedAt: false });
					}
					await chatStore.refreshCurrentChat();
				}
				return;
			}

			throw new Error('Retry is only available for user and assistant messages');
		} catch (error) {
			if (error instanceof Error && error.name !== 'AbortError') {
				toastStore.failed(rewriteNote ? 'rewrite the reply' : 'generate the new reply', error);
			}
		} finally {
			this.isProcessing = false;
			this.stopRequested = false;
			this.roundProgress = null;
		}
	}

	async regenerateLastResponse(action: RegenerateAction = 'replace', note?: string): Promise<void> {
		const state = chatStore.currentChatState;
		if (!state || state.activePath.length === 0) return;

		const lastMessage = state.activePath[state.activePath.length - 1];
		await this.retryMessageResponse(lastMessage.id, action, note);
	}

	/**
	 * Resolve everything a Replace of the newest turn needs before the UI asks or deletes:
	 * the exact target turn, any Manual speaker choice, and the removal count for that choice.
	 * Returns null when cancelled or when the target moved while the choice was open.
	 */
	async prepareLastReplace(note?: string): Promise<LastReplacePlan | null> {
		const initial = chatStore.currentChatState;
		if (!initial) return null;
		const target = initial.activePath[initial.activePath.length - 1];
		if (!target) return null;
		const chatId = initial.chat.id;
		let speakerCharacterId: string | null = null;
		if (isGroupChat(initial.chat) && target.role === 'user') {
			speakerCharacterId = await this.chooseSpeakerForMessage(target.id);
			if (!speakerCharacterId) return null;
		}
		const state = chatStore.currentChatState;
		if (!state || state.chat.id !== chatId) return null;
		const current = state.activePath[state.activePath.length - 1];
		if (!current || current.id !== target.id) return null;
		const removal = replaceRemovalFor(
			state.chat,
			state.allMessages,
			target,
			this.groupChoice,
			speakerCharacterId
		);
		return {
			chatId,
			messageId: target.id,
			note,
			speakerCharacterId,
			count: removal.messages,
			branches: removal.branches,
			needsConfirm: replaceNeedsConfirm(state.chat, removal)
		};
	}

	/** Run a prepared Replace only if the same chat and newest turn are still in place. */
	async confirmLastReplace(plan: LastReplacePlan): Promise<boolean> {
		const state = chatStore.currentChatState;
		if (!state || state.chat.id !== plan.chatId) return false;
		const current = state.activePath[state.activePath.length - 1];
		if (!current || current.id !== plan.messageId) return false;
		await this.retryMessageResponse(
			plan.messageId,
			'replace',
			plan.note,
			plan.speakerCharacterId ? { speakerCharacterId: plan.speakerCharacterId } : undefined
		);
		return true;
	}

	/** Stop whichever reply this chat's Stop button is standing for: the one this page is
	 *  writing, or the one it merely found running (a reply started before a reload, or on
	 *  another device), which travels by request id instead of a controller. */
	cancelGeneration(): void {
		// A round may be between two requests with no controller live yet; the flag stops it
		// before it asks for the next answer.
		this.stopRequested = true;
		if (this.abortController) {
			this.abortController.abort();
			return;
		}
		chatStore.stopLiveElsewhere();
	}

	/** Reply now: immediately ask one member to answer at the current leaf, without sending
	 *  or clearing the composer draft and without consuming the one-time next-send choice. */
	async replyNow(characterId: string): Promise<void> {
		if (this.isProcessing) return;
		this.isProcessing = true;
		this.stopRequested = false;
		this.roundProgress = null;

		try {
			const state = chatStore.currentChatState;
			if (!state) throw new Error('No active chat');
			if (!isGroupChat(state.chat)) throw new Error('Reply now is only available in a group chat.');
			if (state.activePath.length === 0 || !state.chat.activeLeafId) {
				toastStore.warning('Reply now needs an existing turn in the conversation.');
				return;
			}
			const chat = await db.getChat(state.chat.id);
			if (!chat || !isGroupChat(chat)) throw new Error('This group no longer exists.');
			const expectedGroupRev = chat.groupRev ?? 0;
			const parentId = state.chat.activeLeafId;
			const keptChoice = this.groupChoice;
			await this.assertGroupSpeakerReady(chat, characterId);
			const freshMessages = await chatStore.freshMessages(chat.id);
			const path = findActivePath(freshMessages, parentId);
			if (path.length === 0) {
				toastStore.warning('Reply now needs an existing turn in the conversation.');
				return;
			}
			const prompt = await this.prepare(
				'send',
				this.withSpeaker({ chatId: chat.id, chatMessages: path, lorebookTrigger: 'normal' }, characterId)
			);
			if (!prompt) return;
			const newId = await this.generateResponse(chat.id, parentId, prompt, 'chat', {
				speakerCharacterId: characterId,
				expectedGroupRev
			});
			if (newId) this.keepChoiceAtLeaf(chat.id, keptChoice, newId);
		} catch (error) {
			if (error instanceof Error && error.name !== 'AbortError') {
				toastStore.failed('generate the reply', error);
			}
		} finally {
			this.isProcessing = false;
			this.stopRequested = false;
			this.roundProgress = null;
		}
	}

	/**
	 * Extend the newest assistant reply in place: rebuild the prompt that would regenerate
	 * it (the path up to its parent), append the reply so far as a trailing assistant turn
	 * plus the preset's continuation instruction, and stream the continuation into the
	 * existing bubble. On success the joined text and accumulated stats are written to the
	 * same row (never stamped as edited); a stop mid-stream keeps the tail that streamed and
	 * joins it like any other continuation, and a stop before the first token touches nothing.
	 */
	async continueMessage(): Promise<void> {
		if (this.isProcessing) return;
		const state = chatStore.currentChatState;
		if (!state) throw new Error('No active chat');
		const leaf = state.activePath[state.activePath.length - 1];
		if (!leaf || leaf.role !== 'assistant') {
			toastStore.warning('Continue needs the newest turn to be an AI reply');
			return;
		}

		this.isProcessing = true;
		this.stopRequested = false;
		this.roundProgress = null;
		const isGroup = isGroupChat(state.chat);
		let speakerCharacterId: string | undefined;

		try {
			if (isGroup) {
				speakerCharacterId = leaf.speakerCharacterId ?? undefined;
				if (!speakerCharacterId) {
					throw new Error('This reply has no character in the group. Choose one with Manage group.');
				}
				let freshChat = await db.getChat(state.chat.id);
				if (!freshChat || !isGroupChat(freshChat)) throw new Error('This group no longer exists.');
				const restored = await this.restoreOriginalGroupSpeaker(
					freshChat,
					speakerCharacterId,
					leaf.speakerName
				);
				if (!restored) return;
				freshChat = restored;
				await this.assertGroupSpeakerReady(freshChat, speakerCharacterId);
			}
			// Fresh rows, never the state snapshot: the standing rule for long operations.
			const allMessages = await chatStore.freshMessages(state.chat.id);
			const target = allMessages.find((m) => m.id === leaf.id);
			if (!target) throw new Error('The reply to continue no longer exists.');

			// The same prompt that generated the reply (its parent path), with the reply
			// itself riding as the assembly's continuation tail. A root reply (greeting /
			// opening scene) continues against an empty path.
			const path = target.parentId ? findActivePath(allMessages, target.parentId) : [];

			// The chat's own connection, exactly like a send or a regenerate: a continuation is
			// the same story turn, only picked up mid-sentence. The instruction that follows
			// the reply is the preset's `continuePrompt`, resolved inside assembly.
			// The trace this build produces is deliberately dropped: the turn already carries the
			// record of the scan that opened it, and a continuation is a second scan whose result
			// never shaped the text already on screen.
			const prompt = await this.prepare(
				'continue',
				this.withSpeaker(
					{
						chatId: state.chat.id,
						chatMessages: path,
						continuation: target,
						lorebookTrigger: 'continue'
					},
					speakerCharacterId
				)
			);
			if (!prompt) return;
			const { messages, target: callTarget, continuationSent, oneShotSteering } = prompt;

			// After the review, never before it: the bubble must not sit there filling in
			// while the request behind it is still a question.
			this.abortController = new AbortController();
			chatStore.startStream(state.chat.id, {
				continuingMessageId: leaf.id,
				...(speakerCharacterId ? { speakerCharacterId } : {})
			});

			// The LLM call alone, no db awaits. Continue is the one story path that still
			// persists its own turn, so this clock is still its own to keep.
			const startedAt = performance.now();
			const result = await llmService.complete(callTarget, {
				messages,
				source: 'continue',
				onToken: (token) => {
					chatStore.appendStreamingContent(token);
				},
				onThinkingToken: (token) => {
					chatStore.appendStreamingThinking(token);
				},
				signal: this.abortController.signal
			});
			// Null rather than a number when the request lived through a dropped socket: the
			// call now outlives the connection, so the disconnection would be inside this
			// span and would be added to a turn's stored total for good. The same reason the
			// transport nulls its own two clocks (architecture/llm-providers.md).
			const generationMs = result.reattached ? null : Math.round(performance.now() - startedAt);

			// Teach the per-model token calibration from the provider's real prompt_tokens.
			tokenCalibration.record(result.model, countMessages(messages, result.model), result.usage.promptTokens);

			// Sounded on every ending the reader did not cause, the two soft no-ops below
			// included: nothing more is coming either way, and a warning they cannot see from
			// another window is not news.
			if (result.finishReason !== 'cancelled') notifySound('reply-done');

			if (!result.content.trim()) {
				// A stop before the first token is the user's own doing, not a model that
				// answered with nothing, so it passes silently.
				if (result.finishReason !== 'cancelled') toastStore.warning('The model returned no continuation text');
				return;
			}
			// The anchor is the turn's text as the model received it (self-refs expanded, prompt
			// regex applied), so a restatement of a macro-laden greeting is still caught.
			const joined = joinContinuation(target.content, result.content, continuationSent);
			if (joined === target.content) {
				toastStore.warning('The model only restated the existing reply, so nothing was added');
				return;
			}

			await db.applyMessageContinuation(target.id, {
				content: joined,
				thinking: result.thinking
					? target.thinking
						? target.thinking + '\n\n' + result.thinking
						: result.thinking
					: target.thinking,
				tokensPrompt: result.usage.promptTokens,
				tokensCompletion: (target.tokensCompletion ?? 0) + result.usage.completionTokens,
				finishReason: result.finishReason,
				// Unmeasurable this run leaves the turn's stored total alone rather than
				// writing a span that carries a disconnection inside it.
				generationMs: generationMs === null ? target.generationMs : (target.generationMs ?? 0) + generationMs,
				// Accumulated like generationMs, and for the same reason: a continuation is more
				// of this turn's cost, not a second turn. Null only while neither run measured
				// any, so a reasoning-free turn never claims a measured zero. `firstTokenMs` is
				// deliberately not here: the turn started speaking once, on the original run.
				reasoningMs:
					target.reasoningMs === null && result.reasoningMs === null
						? null
						: (target.reasoningMs ?? 0) + (result.reasoningMs ?? 0)
			});
			await db.touchChatActivity(state.chat.id);

			// In-place rewrite contract (same as editMessage): archived turns hand the
			// rewrite to memory. No-op for live turns, and the leaf is virtually always live.
			if (memoryStore.enabled) await this.invalidateMemoryFor(state.chat.id, target.id);
			// The turn ends somewhere else now, which is the only thing a sprite reading
			// was ever about. But re-reading it is a second call, so it is the user's setting.
			if (featurePromptsStore.spritesRereadOnContinue) {
				await this.invalidateSpriteFor(target.id);
			}

			await chatStore.refreshChat(state.chat.id);

			// Steering rode this continuation. It is spent only here, after the persisted write,
			// never on the two soft no-op returns above: no steered output landed there, so
			// the one-shots must survive for the retry. By id, exactly like the two paths the
			// server commits: spending whatever happens to be active at this moment would burn
			// a note the reader armed for the NEXT turn while this one was still running.
			await this.spendOneShotSteering(state.chat.id, oneShotSteering);

			// Fire the memory sidecar in background (don't await).
			this.triggerMemoryMaintenance(state.chat.id);
		} catch (error) {
			// A stop the server never answered: nothing streamed back, so the stored turn
			// stays untouched (the kept-tail case resolves normally above).
			if (!(error instanceof Error && error.name === 'AbortError')) {
				notifySound('failed');
				toastStore.failed('continue the reply', error);
			}
		} finally {
			chatStore.endStream();
			this.abortController = null;
			this.isProcessing = false;
			this.stopRequested = false;
			this.roundProgress = null;
		}
	}

	/**
	 * Write an opening scene as a new ROOT sibling: a beginning beside the ones the chat
	 * already holds, never a replacement for them. A card's greetings are root siblings and
	 * multiple roots are legal, so an opening is one more of the same kind and every surface
	 * that walks the tree handles it without being told.
	 *
	 * `direction` is what the reader typed. Blank means "surprise me"; there is no magic
	 * string for that, because a sentinel the caller has to spell is a second contract.
	 */
	async generateOpeningScene(direction: string, explicitSpeakerCharacterId?: string): Promise<void> {
		if (this.isProcessing) return;
		// The Opening Scene engine can be switched off app-wide (Settings → Engines). Every
		// trigger hides or refuses when it's off; fail loud if something calls in anyway.
		if (!featurePromptsStore.openingSceneEnabled) throw new Error('Opening Scene is turned off in Settings → Engines');
		this.isProcessing = true;
		this.stopRequested = false;
		this.roundProgress = null;
		let streamOpen = false;
		const state = chatStore.currentChatState;

		try {
			if (!state) throw new Error('No active chat');
			const chat = await db.getChat(state.chat.id);
			if (!chat) throw new Error('Chat not found');
			const isGroup = isGroupChat(chat);
			let speakerCharacterId: string | undefined;
			let usedChoice = false;
			if (isGroup) {
				const picked = await this.chooseExplicitSpeaker(chat, 'opening', explicitSpeakerCharacterId);
				if (!picked.characterId) {
					if (picked.cancelled) return;
					throw new Error('Choose which character should write the opening scene first.');
				}
				speakerCharacterId = picked.characterId;
				usedChoice = picked.usedChoice;
				await this.assertGroupSpeakerReady(chat, speakerCharacterId);
			}

			// Create a virtual user message for {{chatHistory}} to inject (not saved to DB)
			const sceneIdea = direction.trim() || 'Surprise me with a compelling opening scene.';
			const openingSceneTemplate = featurePromptsStore.openingScenePromptFor(isGroup);
			// Global engine macros first, then the flow's own {{idea}} key, a call-site
			// substitution deliberately not a macros.ts entry. It is NOT {{scenario}}:
			// that macro belongs to the character card's scenario field, which resolves
			// normally here alongside this direction.
			const openingSceneDirection = substitute(openingSceneTemplate, {
				...resolveMacroValues(
					openingSceneTemplate,
					buildLiveMacroContext({ memory: memoryStore.recall, speakerCharacterId })
				),
				idea: sceneIdea
			});

			const virtualUserMessage: Message = {
				id: 'virtual-opening-scene',
				chatId: state.chat.id,
				parentId: null,
				role: 'user',
				content: openingSceneDirection,
				personaId: null,
				branchLabel: null,
				thinking: null,
				attachments: null,
				createdAt: Date.now(),
				editedAt: null,
				minorEditedAt: null,
				spriteLabel: null,
				model: null,
				provider: null,
				tokensPrompt: null,
				tokensCompletion: null,
				finishReason: null,
				generationMs: null,
				firstTokenMs: null,
				reasoningMs: null,
				lorebook: null,
				siblingIndex: 0
			};

			// Same steering flush as generateResponse: the prompt builder reads the db rows.
			await steeringStore.flush();
			// Build prompt with the virtual user message as the entire chat path, so
			// {{chatHistory}} injects the direction as the one user turn. Rides the engine
			// target: Opening Scene resolves to its own assignment on the Connections page,
			// and assembly must follow the serving connection.
			const { messages, target: callTarget, lorebook, oneShotSteering } = await buildPromptMessages(
				this.withSpeaker(
					{
						chatId: chat.id,
						chatMessages: [virtualUserMessage],
						target: { engine: 'opening-scene' },
						openingScene: true
					},
					speakerCharacterId
				)
			);

			this.abortController = new AbortController();
			chatStore.startStream(state.chat.id, {
				openingScene: true,
				...(speakerCharacterId ? { speakerCharacterId } : {})
			});
			streamOpen = true;

			const commit: import('$shared/generation').GenerationCommit = {
				chatId: state.chat.id,
				parentId: null,
				// The reader asked for this beginning, so it is the one they land on, unless
				// they moved on while it was being written. Off the fresh row rather than the
				// store's snapshot: this is a claim about where the chat stands right now.
				expectedLeafId: chat.activeLeafId,
				claimsRoot: true,
				lorebook,
				spendSteeringIds: oneShotSteering.map((note) => note.id)
			};
			if (isGroup && speakerCharacterId) {
				commit.speakerCharacterId = speakerCharacterId;
				commit.expectedGroupRev = chat.groupRev ?? 0;
			}

			// Written by the SERVER when the model stops, like any reply. A root sibling,
			// appended after whatever roots are already there, with the sibling index and the
			// root claim both resolved against fresh rows inside the commit's own transaction
			// rather than read here and used a paragraph later. No user turn is saved: the
			// direction was context, not something the reader said in the story.
			const result = await llmService.complete(callTarget, {
				messages,
				source: 'opening-scene',
				onToken: (token) => {
					chatStore.appendStreamingContent(token);
				},
				onThinkingToken: (token) => {
					chatStore.appendStreamingThinking(token);
				},
				signal: this.abortController.signal,
				commit
			});

			if (result.finishReason !== 'cancelled') notifySound('reply-done');

			// Same stop contract as generateResponse: keep what streamed, and treat a stop
			// before the first token as a plain abort (nothing to persist).
			if (!result.committedMessageId) return;

			if (usedChoice) this.clearGroupChoice();
			// Teach the per-model token calibration from the provider's real prompt_tokens.
			tokenCalibration.record(result.model, countMessages(messages, result.model), result.usage.promptTokens);

			await chatStore.refreshChat(state.chat.id);

			// Steering rode this opening scene too: the notes were spent inside the commit,
			// and this is the reuse list they leave behind.
			await chatStore.pushSteeringHistory(state.chat.id, spentSteeringTexts(oneShotSteering, result));

			// Fire the memory sidecar in background (don't await).
			this.triggerMemoryMaintenance(state.chat.id);
		} catch (error) {
			if (error instanceof Error && error.name === 'AbortError') {
				// User cancelled
			} else if (error instanceof Error) {
				notifySound('failed');
				// Same re-read as generateResponse: the scene is the server's to write, so a
				// break here does not mean none landed.
				if (state) await this.refreshAfterFailure(state.chat.id);
				toastStore.failed('generate the opening scene', error);
			}
		} finally {
			if (streamOpen) chatStore.endStream();
			this.abortController = null;
			this.isProcessing = false;
			this.stopRequested = false;
			this.roundProgress = null;
		}
	}

	/**
	 * Add one turn to the end of the visible path and generate nothing.
	 *
	 * The composer's two Insert rows pass no content and leave an empty turn to type into;
	 * `/say` passes the line the user already typed. Same insert either way, which is what
	 * keeps "a turn that asks for no reply" a single recipe.
	 */
	async insertDummyMessage(
		role: 'user' | 'assistant',
		content = '',
		explicitSpeakerCharacterId?: string
	): Promise<void> {
		if (this.warnIfBusy()) return;
		const state = chatStore.currentChatState;
		if (!state) throw new Error('No active chat');

		if (isGroupChat(state.chat)) {
			const expectedLeafId = state.chat.activeLeafId;
			const expectedGroupRev = state.chat.groupRev ?? 0;
			const keptChoice = this.groupChoice;
			let speakerCharacterId: string | undefined;
			let speakerName: string | null = null;
			if (role === 'assistant') {
				const freshChat = await db.getChat(state.chat.id);
				if (!freshChat || !isGroupChat(freshChat)) throw new Error('This group no longer exists.');
				const picked = await this.chooseExplicitSpeaker(
					freshChat,
					'manual',
					explicitSpeakerCharacterId
				);
				if (!picked.characterId) {
					if (!picked.cancelled) {
						toastStore.warning('Choose which character should be credited for this message.');
					}
					return;
				}
				const member = await this.assertGroupSpeakerReady(freshChat, picked.characterId);
				speakerCharacterId = member.characterId;
				speakerName = member.label;
			}
			const dummyMessage = this.buildMessageRow({
				chatId: state.chat.id,
				parentId: expectedLeafId,
				role,
				content,
				speakerCharacterId,
				speakerName,
				siblingIndex: await db.getNextSiblingIndex(state.chat.id, expectedLeafId)
			});
			try {
				await db.appendGroupMessage(dummyMessage, expectedLeafId, expectedGroupRev);
			} catch (error) {
				toastStore.failed('insert the message', error);
				return;
			}
			if (dummyMessage.role === 'user') {
				chatCastStore.setPersonaForChat(state.chat.id, dummyMessage.personaId);
			}
			await chatStore.refreshCurrentChat();
			this.keepChoiceAtLeaf(state.chat.id, keptChoice, dummyMessage.id);
			return;
		}

		const dummyMessage = await this.createMessage({
			chatId: state.chat.id,
			parentId: state.chat.activeLeafId,
			role,
			content,
			siblingIndex: await db.getNextSiblingIndex(state.chat.id, state.chat.activeLeafId)
		});

		await this.updateSingleChatPointers(state.chat, dummyMessage.id);

		await chatStore.refreshCurrentChat();
	}

	/**
	 * Fire-and-forget chat-memory upkeep after a turn: extract any newly-eligible batches and
	 * promote, both capped per turn. Nothing is rolled back: the archive boundary is derived
	 * from the episodes' own coverage, so a path change re-answers it without a write. No-op
	 * when memory is off for this chat. Never blocks generation.
	 */
	private triggerMemoryMaintenance(chatId: string): void {
		const state = chatStore.currentChatState;
		if (!state || state.chat.id !== chatId) return;
		memoryStore.maintainAfterTurn({
			chatId,
			allMessages: state.allMessages,
			leafId: state.chat.activeLeafId,
			characterId: state.chat.characterId,
			characterVersionId: state.chat.characterVersionId,
			personaId: chatPersonaClaim(state.chat),
			presetId: chatPresetClaim(state.chat),
			lorebookIds: chatLorebookClaim(state.chat),
			mutedLorebookIds: chatMutedLorebookClaim(state.chat)
		});
	}

	private async createMessage(
		data: Partial<Message> & {
			chatId: string;
			role: 'user' | 'assistant' | 'system';
			content: string;
		}
	): Promise<Message> {
		const message = this.buildMessageRow(data);
		await this.persistMessageRow(message);
		return message;
	}

	/**
	 * The row a turn will be, before it is one. Split from the insert for the send path,
	 * which has to show the reader the prompt this turn produces before writing it: the
	 * object it reviews and the object it stores are then the same one by construction.
	 */
	private buildMessageRow(
		data: Partial<Message> & {
			chatId: string;
			role: 'user' | 'assistant' | 'system';
			content: string;
		}
	): Message {
		return {
			id: crypto.randomUUID(),
			chatId: data.chatId,
			parentId: data.parentId ?? null,
			role: data.role,
			content: data.content,
			// Lock the persona this message belongs to. New user messages capture the persona
			// the chat is being played as; branches/clones pass the source message's personaId
			// to inherit it. Assistant/system messages never carry a persona.
			personaId:
				data.role === 'user'
					? data.personaId !== undefined
						? data.personaId
						: chatPersonaEntry(chatStore.activeChat)?.id ?? null
					: null,
			speakerCharacterId: data.speakerCharacterId ?? null,
			speakerName: data.speakerName ?? null,
			branchLabel: data.branchLabel ?? null,
			thinking: data.thinking ?? null,
			attachments: data.attachments?.length ? data.attachments : null,
			createdAt: Date.now(),
			editedAt: null,
			minorEditedAt: null,
			// Always unread at birth: the Sprites engine reads a turn once it exists,
			// never as part of writing it.
			spriteLabel: null,
			model: data.model ?? null,
			provider: data.provider ?? null,
			tokensPrompt: data.tokensPrompt ?? null,
			tokensCompletion: data.tokensCompletion ?? null,
			finishReason: data.finishReason ?? null,
			generationMs: data.generationMs ?? null,
			firstTokenMs: data.firstTokenMs ?? null,
			reasoningMs: data.reasoningMs ?? null,
			// Only a generation carries one. Every other door into this method (inserted turns,
			// seeded greetings, branches, clones) leaves it null, which is the honest answer:
			// no scan ran for that row.
			lorebook: data.lorebook ?? null,
			siblingIndex: data.siblingIndex ?? 0
		};
	}

	private async persistMessageRow(message: Message): Promise<void> {
		await db.insertMessage(message);
		// Keep the chat→persona index in step with the persona this message just locked
		// in, so the welcome/chat lists show whose persona the chat belongs to.
		if (message.role === 'user') chatCastStore.setPersonaForChat(message.chatId, message.personaId);
	}

	/**
	 * Re-read a chat on the way out of a failed generation, so a reply the server did land
	 * before the break is on screen rather than waiting for the next thing that refreshes.
	 *
	 * It must not throw: `loadChatState` does when the chat is gone, which is exactly the
	 * case a remote delete produces, and a refresh raising from inside a catch would replace
	 * the failure it was meant to precede with "Chat <id> not found". The failure it hides is
	 * already being surfaced by the caller, so this one only needs the console.
	 */
	private async refreshAfterFailure(chatId: string): Promise<void> {
		try {
			await chatStore.refreshChat(chatId);
		} catch (refreshError) {
			console.error('[chat] post-failure refresh failed:', refreshError);
		}
	}

	/**
	 * Spend the one-shot steering notes that rode a generation, and record their texts in
	 * the chat's reuse history. Called ONLY after a persisted success, never on an abort,
	 * an error, or continue's no-new-content soft return, so a failed steered turn keeps
	 * its guidance armed for the retry.
	 *
	 * Continue is the only caller left: the two paths the server commits spend inside that
	 * commit, because the page that asked for them may never come back. It takes the notes
	 * the PROMPT resolved rather than whatever is active now, the same rule, so a note the
	 * reader armed for the next turn while this one was running is not burned by it.
	 */
	private async spendOneShotSteering(chatId: string, rode: { id: string; text: string }[]): Promise<void> {
		if (!featurePromptsStore.steeringEnabled || rode.length === 0) return;
		const spent = await steeringStore.consumeById(rode.map((note) => note.id));
		await chatStore.pushSteeringHistory(chatId, rode.filter((n) => spent.has(n.id)).map((n) => n.text));
	}

	/**
	 * Build a generation's prompt and put it through the hold, before this path has written
	 * anything at all.
	 *
	 * Null is the reader cancelling the review, and every caller reads it the same way: leave
	 * the chat exactly as they found it. That is why the hold lives here rather than beside
	 * the LLM call. A turn already inserted or a leaf already moved would have to be undone,
	 * and an undo is not what "cancel" means.
	 *
	 * What comes back carries the reader's edits as its messages and everything else the
	 * build resolved untouched: the lorebook trace and the one-shot steering ids describe the
	 * scan and the guidance that shaped this prompt, which happened either way.
	 */
	private async prepare(gate: HoldGate, context: PromptBuildContext): Promise<BuiltPrompt | null> {
		// Commit any steering-note edit still sitting in its debounce window: the prompt
		// builder reads the note rows from the db, not the store's copy.
		await steeringStore.flush();
		const built = await buildPromptMessages(context);
		const approved = await promptHoldStore.review(gate, built.messages, built.target);
		if (!approved) return null;
		return { ...built, messages: approved };
	}

	/** `prepare` for the paths whose prompt is simply the story up to a leaf. Chat history
	 *  reaches it through the preset's own {{chatHistory}} macro. */
	private async prepareFromLeaf(
		gate: HoldGate,
		chatId: string,
		leafId: string,
		lorebookTrigger: LorebookTrigger,
		speakerCharacterId?: string
	): Promise<BuiltPrompt | null> {
		const messages = await chatStore.freshMessages(chatId);
		return this.prepare(
			gate,
			this.withSpeaker(
				{ chatId, chatMessages: findActivePath(messages, leafId), lorebookTrigger },
				speakerCharacterId
			)
		);
	}

	/** A retry's prompt with the reply itself riding as the tail. Read from fresh rows, since the
	 *  text sent is the text a replace is about to delete. */
	private async prepareRewrite(
		chatId: string,
		replyId: string,
		parentId: string,
		note: string,
		speakerCharacterId?: string
	): Promise<BuiltPrompt | null> {
		const messages = await chatStore.freshMessages(chatId);
		const reply = messages.find((m) => m.id === replyId);
		if (!reply) throw new Error('That reply no longer exists');
		return this.prepare(
			'regenerate',
			this.withSpeaker(
				{
					chatId,
					chatMessages: findActivePath(messages, parentId),
					rewrite: { message: reply, note },
					lorebookTrigger: 'swipe'
				},
				speakerCharacterId
			)
		);
	}
}

export const messageStore = new MessageStore();
