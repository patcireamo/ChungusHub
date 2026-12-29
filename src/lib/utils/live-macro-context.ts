/**
 * Live MacroContext from the current stores: how the substitute-level surfaces
 * (the opening scene, Continue, the composer transforms) resolve the global engine
 * macros exactly like a preset does. The generation path keeps its db-sourced
 * construction in prompt-builder.ts; this is the store-sourced equivalent,
 * mirroring the same character/persona/lorebook resolution the token meters use.
 *
 * Deliberately NOT imported by the memory store (it builds its context from its
 * own ChatCtx). This module imports chatStore, which imports memoryStore,
 * and that would close an import cycle.
 */

import type { Message } from '$lib/types/chat';
import { expandMacros, type MacroContext, type PromptCharacter } from '$lib/macros';
import { resolveLorebooks } from '$lib/lorebook/engine';
import { lorebookHistory, lorebookScanFields, type LorebookTrigger } from '$lib/lorebook/types';
import { chatStore } from '$lib/stores/chat.svelte';
import { characterLibraryStore } from '$lib/stores/characterLibrary.svelte';
import { lorebookStore } from '$lib/lorebook/store.svelte';
import { lorebookSettingsStore } from '$lib/lorebook/settings.svelte';
import { presetControlsStore } from '$lib/stores/presetControls.svelte';
import { steeringStore } from '$lib/stores/steering.svelte';
import { steeringScanText, steeringTargetForChat } from '$lib/types/steering';
import {
	chatLorebookClaim,
	chatMutedLorebookClaim,
	chatPersonaEntry,
	chatPreset,
	resolvePromptTarget,
	toPromptCharacter
} from './chat-setup';
import { countTokens } from '$lib/tokenizer/count';
import { groupMemberById, isGroupChat, orderedGroupMembers } from './group-plan';

export interface LiveMacroContextOptions {
	/** The message path macros read chat state from; defaults to the active path. */
	chatMessages?: Message[];
	/** The {{memory}} recall text, supplied by the caller so this module never imports the memory store. */
	memory?: string;
	/** Which generation this context serves, for entries that fire on only some kinds.
	 *  Absent = a plain send. */
	lorebookTrigger?: LorebookTrigger;
	/** Group chats: the speaker this surface is acting for (the next caller's groupPlan[0]). */
	speakerCharacterId?: string;
}

export function buildLiveMacroContext(opts: LiveMacroContextOptions = {}): MacroContext {
	const activeChat = chatStore.activeChat;
	const groupChat = isGroupChat(activeChat);
	const speakerMember = groupChat ? groupMemberById(activeChat, opts.speakerCharacterId ?? null) : null;
	const boundCharacterId = groupChat ? speakerMember?.characterId ?? null : activeChat?.characterId ?? null;
	const boundVersionId = groupChat
		? speakerMember?.characterVersionId ?? null
		: activeChat?.characterVersionId ?? null;
	const characterEntry = boundCharacterId
		? characterLibraryStore.entries.find(
				(e) => e.id === boundCharacterId && e.type === 'character'
			) ?? null
		: null;
	// A pinned chat (or group member) plays against its pinned variant's data, same rule as
	// the meters and the generation path (prompt-builder swaps in the pinned version's data too).
	const characterData = characterEntry
		? characterLibraryStore.dataForVersion(characterEntry, boundVersionId)
		: null;
	const character: PromptCharacter | null = characterEntry && characterData
		? {
				name: groupChat && speakerMember ? speakerMember.label : characterEntry.identity.name,
				traits: characterData.traits,
				storyNotes: ''
			}
		: null;
	const chatMessages = opts.chatMessages ?? chatStore.currentChatState?.activePath ?? [];
	const preset = chatPreset(activeChat);
	// Same budget derivation as buildMacroContext (share of the prompt budget, counted with
	// the active model's encoding), so these surfaces inject the same block the prompt does.
	const lorebookSettings = lorebookSettingsStore.settings;
	const promptTarget = resolvePromptTarget(activeChat);
	const lorebookBudget =
		lorebookSettings.budgetPercent > 0
			? {
					maxTokens: Math.floor((promptTarget.contextBudget * lorebookSettings.budgetPercent) / 100),
					count: (text: string) => countTokens(text, promptTarget.model)
				}
			: undefined;
	const persona = chatPersonaEntry(activeChat);
	const base: MacroContext = {
		resolvedPersona: toPromptCharacter(persona),
		resolvedCharacters: character ? [character] : [],
		...(groupChat && activeChat
			? {
					groupNames: orderedGroupMembers(activeChat).map((member) => member.label),
					speakerName: speakerMember?.label,
					groupTitle: activeChat.title
				}
			: {}),
		chatMessages,
		controls: preset?.controls ?? [],
		customFields: presetControlsStore.valuesFor(preset?.id ?? null),
		memory: opts.memory ?? ''
	};
	// One scan, resolved against a context that carries no lore yet: same shape as
	// buildMacroContext, through the same resolver, so these surfaces cannot select
	// differently from the prompt they sit beside.
	const lore = resolveLorebooks({
		books: lorebookStore.booksForChat({
			cards: [...(characterData?.lorebookIds ?? []), ...(persona?.data.lorebookIds ?? [])],
			chat: chatLorebookClaim(activeChat),
			muted: chatMutedLorebookClaim(activeChat)
		}),
		messages: chatMessages.map((m) => m.content),
		// The steering these surfaces sit beside is scannable, through the store's gated
		// resolver so the notes are exactly the ones the prompt would carry, and none at all
		// when the engine is off, which is the whole reason the gate lives in the store.
		fields: lorebookScanFields(
			base.resolvedCharacters ?? [],
			base.resolvedPersona,
			steeringScanText(
				steeringStore.promptNotesFor(
					steeringTargetForChat(activeChat, groupChat ? speakerMember?.characterId : undefined)
				)
			)
		),
		trigger: opts.lorebookTrigger,
		history: lorebookHistory(chatMessages),
		settings: lorebookSettings,
		expand: (text) => expandMacros(text, base),
		budget: lorebookBudget
	});
	return { ...base, lorebook: lore.text, lorebookTrace: lore.trace };
}
