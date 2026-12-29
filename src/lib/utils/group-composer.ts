/**
 * Pure display rules for the group composer's speaker controls and member health.
 *
 * Kept free of stores and Svelte so the composer, the setup panel and the isolated tests
 * read the same wording about who speaks next, how large a round is, and why a member
 * cannot answer right now.
 */
import type { Chat, GroupMember } from '$lib/types/chat';
import { isGroupChat } from './group-plan';

export type GroupMemberProblem = 'missing-card' | 'missing-version' | 'invalid-version';

export interface GroupMemberLookup {
	hasCharacter(characterId: string): boolean;
	versionsOf(characterId: string): string[];
	hasVersion(characterId: string, versionId: string): boolean;
}

/** Mirrors the generation path's speaker readiness check over the library store. */
export function groupMemberProblem(
	member: GroupMember,
	lookup: GroupMemberLookup
): GroupMemberProblem | null {
	if (!lookup.hasCharacter(member.characterId)) return 'missing-card';
	if (member.characterVersionId) {
		return lookup.hasVersion(member.characterId, member.characterVersionId)
			? null
			: 'invalid-version';
	}
	return lookup.versionsOf(member.characterId).length > 0 ? 'missing-version' : null;
}

export interface GroupMemberSheetLookup extends GroupMemberLookup {
	cardData(characterId: string): { lorebookIds?: string[] } | null;
	versionData(characterId: string, versionId: string): { lorebookIds?: string[] } | null;
}

/**
 * Linked books on one member's effective sheet, mirroring prompt-builder: a pinned version
 * plays its own sheet, an unpinned versioned character has no valid sheet, and only an
 * unversioned character plays the live card. Never falls back across versions.
 */
export function groupMemberBookIds(
	member: GroupMember | null,
	lookup: GroupMemberSheetLookup
): string[] {
	if (!member || !lookup.hasCharacter(member.characterId)) return [];
	let data: { lorebookIds?: string[] } | null;
	if (member.characterVersionId) {
		data = lookup.versionData(member.characterId, member.characterVersionId);
	} else if (lookup.versionsOf(member.characterId).length > 0) {
		data = null;
	} else {
		data = lookup.cardData(member.characterId);
	}
	return [...new Set(data?.lorebookIds ?? [])];
}

/** The figure a prompt would be built for right now: an active round step, then the live
 *  stream's speaker, then the planned next speaker. Null when nobody will answer. */
export function groupNextSpeakerMember(input: {
	members: GroupMember[];
	plan: string[];
	roundProgress: string | null;
	streamSpeakerId: string | null;
}): GroupMember | null {
	const id =
		groupSpeakerIdForProgress(input.members, input.roundProgress) ??
		input.streamSpeakerId ??
		input.plan[0] ??
		null;
	return id ? (input.members.find((member) => member.characterId === id) ?? null) : null;
}

export function groupMemberProblemText(problem: GroupMemberProblem, member: GroupMember): string {
	switch (problem) {
		case 'missing-card':
			return `The character card for ${member.label} is missing.`;
		case 'missing-version':
			return `${member.label} has no pinned character version.`;
		case 'invalid-version':
			return `The pinned character version for ${member.label} is invalid.`;
	}
}

export function roundMemberCount(members: GroupMember[]): number {
	return members.filter((member) => !member.muted).length;
}

export function groupSpeakerIdForProgress(
	members: GroupMember[],
	progress: string | null
): string | null {
	if (!progress) return null;
	const label = progress.split(' · ')[0]?.trim();
	if (!label) return null;
	return members.find((member) => member.label === label)?.characterId ?? null;
}

export interface GroupSpeakerTriggerState {
	kind: 'progress' | 'next' | 'send-only';
	speakerId: string | null;
	name: string | null;
	/** Round size during a round, or `Round (N)` when several calls are planned. */
	detail: string | null;
	/** Short form kept visible on narrow screens: progress stays `2/3`, a round `(2)`. */
	compactDetail: string | null;
	text: string;
	ariaLabel: string;
}

/** What the composer's speaker control shows: progress in a round, the next speaker and
 *  round size, or `Send only` when no model call will follow the send. */
export function groupSpeakerTriggerState(input: {
	chat: Pick<Chat, 'groupMode' | 'groupMembers'> | null;
	members: GroupMember[];
	plan: string[];
	choice: string | 'round' | null;
	roundProgress: string | null;
}): GroupSpeakerTriggerState | null {
	if (!isGroupChat(input.chat)) return null;
	if (input.roundProgress) {
		const [name, ...rest] = input.roundProgress.split(' · ');
		const detail = rest.join(' · ') || null;
		return {
			kind: 'progress',
			speakerId: groupSpeakerIdForProgress(input.members, input.roundProgress),
			name: name ?? input.roundProgress,
			detail,
			compactDetail: detail,
			text: input.roundProgress,
			ariaLabel: `Replying: ${input.roundProgress}`
		};
	}
	const nextId = input.plan[0] ?? null;
	const nextMember = nextId
		? (input.members.find((member) => member.characterId === nextId) ?? null)
		: null;
	if (!nextMember) {
		return {
			kind: 'send-only',
			speakerId: null,
			name: null,
			detail: null,
			compactDetail: null,
			text: 'Send only',
			ariaLabel: 'Send only. Change who answers next'
		};
	}
	const round = input.plan.length > 1 || input.choice === 'round';
	const detail = round ? `Round (${input.plan.length})` : null;
	return {
		kind: 'next',
		speakerId: nextMember.characterId,
		name: nextMember.label,
		detail,
		compactDetail: round ? `(${input.plan.length})` : null,
		text: detail ? `Next: ${nextMember.label} · ${detail}` : `Next: ${nextMember.label}`,
		ariaLabel: detail
			? `Next speaker: ${nextMember.label}. ${detail}. Change next speaker`
			: `Next speaker: ${nextMember.label}. Change next speaker`
	};
}

/** One announcement per speaker/round change, never per streamed token. */
export function groupSpeakerAnnouncement(state: GroupSpeakerTriggerState | null): string {
	if (!state || state.kind === 'send-only') return '';
	if (state.kind === 'progress') {
		return state.detail
			? `Replying now: ${state.name}, ${state.detail}`
			: `Replying now: ${state.name}`;
	}
	return state.detail ? `Next reply: ${state.name}, ${state.detail}` : `Next reply: ${state.name}`;
}
