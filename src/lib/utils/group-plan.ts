/**
 * Pure speaker planning for group chats.
 *
 * Kept free of stores and database imports so the generation store, the prompt meters
 * and the tests all read the same rule. Order comes from the visible active path, never
 * a global counter: a swipe or loading an older branch therefore lands on the right
 * character.
 */
import type { Chat, GroupMember, Message } from '$lib/types/chat';
import { findActivePath, subtreeBlastRadius } from './message-tree';

export type GroupChoice = string | 'round' | null;

export function isGroupChat(chat: Pick<Chat, 'groupMode'> | null | undefined): boolean {
	return !!chat?.groupMode;
}

export function orderedGroupMembers(
	chat: Pick<Chat, 'groupMembers'> | null | undefined
): GroupMember[] {
	return [...(chat?.groupMembers ?? [])].sort((a, b) => a.position - b.position);
}

export function groupMemberById(
	chat: Pick<Chat, 'groupMembers'> | null | undefined,
	characterId: string | null | undefined
): GroupMember | null {
	if (!characterId) return null;
	return orderedGroupMembers(chat).find((member) => member.characterId === characterId) ?? null;
}

/** The last character answer on the visible path, or null before anyone has spoken. */
export function lastGroupSpeakerId(activePath: Message[]): string | null {
	for (let i = activePath.length - 1; i >= 0; i -= 1) {
		const row = activePath[i];
		if (row.role === 'assistant' && typeof row.speakerCharacterId === 'string' && row.speakerCharacterId) {
			return row.speakerCharacterId;
		}
	}
	return null;
}

/**
 * Rotate: first non-muted member after the last figure answer on the active path, wrapping
 * at the end. A last speaker no longer in the cast restarts at the first available member.
 */
export function nextRotateSpeaker(
	chat: Pick<Chat, 'groupMembers'>,
	activePath: Message[]
): string | null {
	const members = orderedGroupMembers(chat);
	if (members.length === 0) return null;
	const lastSpeaker = lastGroupSpeakerId(activePath);
	const lastIndex = lastSpeaker ? members.findIndex((member) => member.characterId === lastSpeaker) : -1;
	if (lastIndex >= 0) {
		for (let step = 1; step <= members.length; step += 1) {
			const member = members[(lastIndex + step) % members.length];
			if (!member.muted) return member.characterId;
		}
		return null;
	}
	for (const member of members) {
		if (!member.muted) return member.characterId;
	}
	return null;
}

/**
 * Planned speaker ids for the next send:
 * - manual with no one-time choice: none (Send only)
 * - one-time member choice: that member, even when muted (overrides mute once)
 * - one-time round: every non-muted member once, in cast order
 * - rotate (default): the next non-muted member after the active path's last speaker
 */
export function planGroupSpeakers(
	chat: Pick<Chat, 'groupMode' | 'groupMembers'>,
	activePath: Message[],
	choice: GroupChoice
): string[] {
	if (!isGroupChat(chat)) return [];
	const members = orderedGroupMembers(chat);
	if (members.length === 0) return [];

	if (choice === 'round') return members.filter((member) => !member.muted).map((member) => member.characterId);
	if (choice) {
		const chosen = members.find((member) => member.characterId === choice);
		if (chosen) return [chosen.characterId];
	}

	if (chat.groupMode !== 'rotate') return [];
	const next = nextRotateSpeaker(chat, activePath);
	return next ? [next] : [];
}

/**
 * The turns a Replace on this message would delete: the message itself and everything
 * below it for an assistant turn, or only the same-speaker replies below a user turn in a
 * group (another speaker there is an alternative branch). Shared by the transcript's count
 * and by command/hotkey Replace, so one confirmation can never name another number.
 */
export interface ReplaceRemoval {
	/** Every turn the Replace removes once the new reply lands (assistant self included). */
	messages: number;
	/** Distinct timelines among them, for the confirmation copy. */
	branches: number;
	/** Turns below the replaced message: the gate that decides whether to ask at all. */
	following: number;
}

/** Groups confirm every Replace that deletes; single chats only when turns below go too. */
export function replaceNeedsConfirm(
	chat: Pick<Chat, 'groupMode'> | null | undefined,
	removal: ReplaceRemoval
): boolean {
	return isGroupChat(chat) ? removal.messages > 0 : removal.following > 0;
}

export function replaceRemovalFor(
	chat: Pick<Chat, 'groupMode' | 'groupMembers'> | null | undefined,
	allMessages: Message[],
	message: Pick<Message, 'id' | 'role' | 'parentId'>,
	groupChoice: GroupChoice,
	speakerOverride?: string | null
): ReplaceRemoval {
	const below = subtreeBlastRadius(allMessages, message.id, { includeSelf: false });
	if (message.role !== 'user') {
		const blast = subtreeBlastRadius(allMessages, message.id);
		return { messages: blast.messages, branches: below.branches, following: below.messages };
	}
	if (!isGroupChat(chat)) {
		return { messages: below.messages, branches: below.branches, following: below.messages };
	}
	const path = findActivePath(allMessages, message.id);
	const target =
		speakerOverride ?? (chat ? planGroupSpeakers(chat, path, groupChoice)[0] ?? null : null);
	// Manual without a choice has no target yet; callers must resolve the speaker first so
	// they cannot show an all-branches number for a replace that will remove one speaker.
	if (!target) return { messages: 0, branches: 0, following: 0 };
	let messages = 0;
	let branches = 0;
	for (const child of allMessages) {
		if (child.parentId !== message.id || child.role !== 'assistant') continue;
		if (child.speakerCharacterId !== target) continue;
		const blast = subtreeBlastRadius(allMessages, child.id);
		messages += blast.messages;
		branches += blast.branches;
	}
	return { messages, branches, following: messages };
}
