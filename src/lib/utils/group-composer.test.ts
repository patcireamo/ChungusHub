import { describe, expect, test } from 'bun:test';
import type { Chat, GroupMember } from '$lib/types/chat';
import {
	groupMemberBookIds,
	groupMemberProblem,
	groupMemberProblemText,
	groupNextSpeakerMember,
	groupSpeakerAnnouncement,
	groupSpeakerIdForProgress,
	groupSpeakerTriggerState,
	roundMemberCount,
	type GroupMemberLookup,
	type GroupMemberSheetLookup
} from './group-composer';

const member = (
	characterId: string,
	position: number,
	overrides: Partial<GroupMember> = {}
): GroupMember => ({
	characterId,
	characterVersionId: null,
	position,
	muted: false,
	label: characterId,
	...overrides
});

const lookup = (
	characters: string[],
	versions: Record<string, string[]>
): GroupMemberLookup => ({
	hasCharacter: (id) => characters.includes(id),
	versionsOf: (id) => versions[id] ?? [],
	hasVersion: (id, versionId) => (versions[id] ?? []).includes(versionId)
});

describe('group member readiness', () => {
	test('reports a missing card before any version problem', () => {
		const m = member('lila', 0, { characterVersionId: 'v1' });
		expect(groupMemberProblem(m, lookup([], {}))).toBe('missing-card');
		expect(groupMemberProblemText('missing-card', m)).toContain('lila');
	});

	test('an unversioned character is ready, while a versioned one without a pin is not', () => {
		const unversioned = member('lila', 0);
		expect(groupMemberProblem(unversioned, lookup(['lila'], {}))).toBeNull();

		const pinnedNeeded = member('lila', 0);
		expect(groupMemberProblem(pinnedNeeded, lookup(['lila'], { lila: ['v1'] }))).toBe(
			'missing-version'
		);
	});

	test('a valid bound version is ready and a dangling one is refused', () => {
		const valid = member('lila', 0, { characterVersionId: 'v1' });
		expect(groupMemberProblem(valid, lookup(['lila'], { lila: ['v1', 'v2'] }))).toBeNull();

		const invalid = member('lila', 0, { characterVersionId: 'gone' });
		expect(groupMemberProblem(invalid, lookup(['lila'], { lila: ['v1'] }))).toBe('invalid-version');
		expect(groupMemberProblemText('invalid-version', invalid)).toContain('lila');
	});
});

describe('effective lorebooks for the next speaker', () => {
	const sheets = (
		cards: Record<string, string[]>,
		versions: Record<string, Record<string, string[]>> = {}
	): GroupMemberSheetLookup => ({
		hasCharacter: (id) => id in cards || id in versions,
		versionsOf: (id) => Object.keys(versions[id] ?? {}),
		hasVersion: (id, versionId) => versionId in (versions[id] ?? {}),
		cardData: (id) => (id in cards ? { lorebookIds: cards[id] } : null),
		versionData: (id, versionId) => {
			const ids = versions[id]?.[versionId];
			return ids ? { lorebookIds: ids } : null;
		}
	});

	test('only the next speaker card contributes books, never another member card', () => {
		const lila = member('lila', 0, { label: 'Lila' });
		const elara = member('elara', 1, { label: 'Elara' });
		const lookup = sheets({ lila: ['lila-book'], elara: ['elara-book'] });

		const first = groupNextSpeakerMember({
			members: [lila, elara],
			plan: ['lila'],
			roundProgress: null,
			streamSpeakerId: null
		});
		expect(first?.characterId).toBe('lila');
		expect(groupMemberBookIds(first, lookup)).toEqual(['lila-book']);

		const second = groupNextSpeakerMember({
			members: [lila, elara],
			plan: ['elara'],
			roundProgress: null,
			streamSpeakerId: null
		});
		expect(second?.characterId).toBe('elara');
		expect(groupMemberBookIds(second, lookup)).toEqual(['elara-book']);
	});

	test('pinned versions use their own sheet, and invalid or missing pins contribute none', () => {
		const lookup = sheets(
			{ lila: ['live-book'] },
			{ lila: { v1: ['v1-book'], v2: ['v2-book'] } }
		);
		expect(groupMemberBookIds(member('lila', 0, { characterVersionId: 'v2' }), lookup)).toEqual([
			'v2-book'
		]);
		expect(groupMemberBookIds(member('lila', 0), lookup)).toEqual([]);
		expect(
			groupMemberBookIds(member('lila', 0, { characterVersionId: 'gone' }), lookup)
		).toEqual([]);
		expect(groupMemberBookIds(member('ghost', 0), lookup)).toEqual([]);
	});

	test('unversioned cards use their live books once, and no next speaker means none', () => {
		const lookup = sheets({ lila: ['shared', 'shared', 'lila-only'] });
		expect(groupMemberBookIds(member('lila', 0), lookup)).toEqual(['shared', 'lila-only']);
		expect(groupMemberBookIds(null, lookup)).toEqual([]);
	});

	test('an active round step or stream speaker outranks the planned speaker', () => {
		const lila = member('lila', 0, { label: 'Lila' });
		const elara = member('elara', 1, { label: 'Elara' });
		const members = [lila, elara];
		expect(
			groupNextSpeakerMember({
				members,
				plan: ['lila'],
				roundProgress: 'Elara · 2/2',
				streamSpeakerId: 'lila'
			})?.characterId
		).toBe('elara');
		expect(
			groupNextSpeakerMember({
				members,
				plan: ['lila'],
				roundProgress: null,
				streamSpeakerId: 'elara'
			})?.characterId
		).toBe('elara');
		expect(
			groupNextSpeakerMember({
				members,
				plan: ['lila'],
				roundProgress: null,
				streamSpeakerId: null
			})?.characterId
		).toBe('lila');
		expect(
			groupNextSpeakerMember({
				members,
				plan: [],
				roundProgress: null,
				streamSpeakerId: null
			})
		).toBeNull();
	});
});

describe('group speaker trigger state', () => {
	const group = (overrides: Partial<Chat> = {}): Chat => ({
		id: 'g',
		title: 'Group',
		createdAt: 1,
		updatedAt: 1,
		rootMessageId: null,
		activeLeafId: null,
		canonLeafId: null,
		settings: null,
		characterId: null,
		characterVersionId: null,
		isFavorite: false,
		featureState: null,
		groupMode: 'rotate',
		groupRev: 0,
		groupMembers: [],
		...overrides
	});

	test('a single-character chat has no group speaker control', () => {
		expect(
			groupSpeakerTriggerState({
				chat: group({ groupMode: null }),
				members: [],
				plan: [],
				choice: null,
				roundProgress: null
			})
		).toBeNull();
	});

	test('shows the next planned speaker, and the round size when several will answer', () => {
		const members = [member('lila', 0, { label: 'Lila' }), member('elara', 1, { label: 'Elara' })];
		const single = groupSpeakerTriggerState({
			chat: group({ groupMembers: members }),
			members,
			plan: ['lila'],
			choice: 'lila',
			roundProgress: null
		})!;
		expect(single).toMatchObject({ kind: 'next', speakerId: 'lila', name: 'Lila', detail: null });
		expect(single.ariaLabel).toContain('Next speaker: Lila');
		expect(single.ariaLabel).toContain('Change next speaker');

		const round = groupSpeakerTriggerState({
			chat: group({ groupMembers: members }),
			members,
			plan: ['lila', 'elara'],
			choice: 'round',
			roundProgress: null
		})!;
		expect(round).toMatchObject({
			kind: 'next',
			speakerId: 'lila',
			name: 'Lila',
			detail: 'Round (2)'
		});
		expect(round.ariaLabel).toContain('Round (2)');

		const oneMemberRound = groupSpeakerTriggerState({
			chat: group({ groupMembers: members }),
			members,
			plan: ['lila'],
			choice: 'round',
			roundProgress: null
		})!;
		expect(oneMemberRound.detail).toBe('Round (1)');
		expect(oneMemberRound.compactDetail).toBe('(1)');
	});

	test('shows Send only when nobody will answer and keeps Reply now possible', () => {
		const members = [member('lila', 0, { label: 'Lila', muted: true })];
		const state = groupSpeakerTriggerState({
			chat: group({ groupMode: 'manual', groupMembers: members }),
			members,
			plan: [],
			choice: null,
			roundProgress: null
		})!;
		expect(state).toMatchObject({ kind: 'send-only', text: 'Send only', speakerId: null });
		expect(state.ariaLabel).toContain('Send only');
		expect(roundMemberCount(members)).toBe(0);
	});

	test('during a round it shows the speaker and step, and the step parses back to the member', () => {
		const members = [
			member('lila', 0, { label: 'Lila' }),
			member('elara', 1, { label: 'Elara' })
		];
		const progress = 'Elara · 2/2';
		const state = groupSpeakerTriggerState({
			chat: group({ groupMembers: members }),
			members,
			plan: [],
			choice: null,
			roundProgress: progress
		})!;
		expect(state).toMatchObject({
			kind: 'progress',
			speakerId: 'elara',
			name: 'Elara',
			detail: '2/2',
			text: progress
		});
		expect(state.ariaLabel).toContain('Replying: Elara · 2/2');
		expect(groupSpeakerIdForProgress(members, progress)).toBe('elara');
		expect(groupSpeakerIdForProgress(members, 'Ghost · 1/2')).toBeNull();
	});

	test('announcements change once per speaker or round change, never per token', () => {
		const members = [member('lila', 0, { label: 'Lila' })];
		const next = groupSpeakerTriggerState({
			chat: group({ groupMembers: members }),
			members,
			plan: ['lila'],
			choice: null,
			roundProgress: null
		});
		const progress = groupSpeakerTriggerState({
			chat: group({ groupMembers: members }),
			members,
			plan: ['lila'],
			choice: null,
			roundProgress: 'Lila · 1/2'
		});
		expect(groupSpeakerAnnouncement(next)).toBe('Next reply: Lila');
		expect(groupSpeakerAnnouncement(progress)).toBe('Replying now: Lila, 1/2');
		expect(groupSpeakerAnnouncement(progress)).toBe(groupSpeakerAnnouncement(progress));
		expect(
			groupSpeakerAnnouncement(
				groupSpeakerTriggerState({
					chat: group({ groupMode: 'manual', groupMembers: members }),
					members,
					plan: [],
					choice: null,
					roundProgress: null
				})
			)
		).toBe('');
	});
});
