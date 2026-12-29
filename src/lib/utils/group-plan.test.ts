import { describe, expect, test } from 'bun:test';
import type { Chat, GroupMember, Message } from '$lib/types/chat';
import {
	lastGroupSpeakerId,
	nextRotateSpeaker,
	planGroupSpeakers,
	replaceNeedsConfirm,
	replaceRemovalFor
} from '$lib/utils/group-plan';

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

const chat = (members: GroupMember[], mode: 'rotate' | 'manual' | null = 'rotate'): Chat => ({
	id: 'chat',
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
	groupMode: mode,
	groupRev: 0,
	groupMembers: members
});

const answer = (id: string, speakerCharacterId?: string): Message => ({
	id,
	chatId: 'chat',
	parentId: null,
	role: 'assistant',
	content: '',
	personaId: null,
	speakerCharacterId: speakerCharacterId ?? null,
	speakerName: null,
	branchLabel: null,
	thinking: null,
	attachments: null,
	createdAt: 1,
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
});

describe('group speaker planning', () => {
	test('rotate starts at the first available member and wraps after the last speaker', () => {
		const cast = [member('lila', 0), member('elara', 1), member('ivy', 2)];
		const group = chat(cast);

		expect(nextRotateSpeaker(group, [])).toBe('lila');
		expect(nextRotateSpeaker(group, [answer('a', 'lila')])).toBe('elara');
		expect(nextRotateSpeaker(group, [answer('a', 'ivy')])).toBe('lila');
	});

	test('rotate skips muted members and still counts a muted last speaker position', () => {
		const cast = [
			member('lila', 0),
			member('elara', 1, { muted: true }),
			member('ivy', 2)
		];
		const group = chat(cast);

		expect(nextRotateSpeaker(group, [])).toBe('lila');
		expect(nextRotateSpeaker(group, [answer('a', 'lila')])).toBe('ivy');
		expect(nextRotateSpeaker(group, [answer('a', 'elara')])).toBe('ivy');
		expect(nextRotateSpeaker(group, [answer('a', 'ivy')])).toBe('lila');
	});

	test('a last speaker no longer in the cast restarts at the first available member', () => {
		const group = chat([member('lila', 0), member('elara', 1), member('ivy', 2)]);
		expect(nextRotateSpeaker(group, [answer('a', 'removed')])).toBe('lila');
	});

	test('manual mode builds no plan without an explicit choice', () => {
		const group = chat([member('lila', 0), member('elara', 1)], 'manual');
		expect(planGroupSpeakers(group, [], null)).toEqual([]);
	});

	test('a one-time member choice wins over mode and may override mute once', () => {
		const group = chat(
			[member('lila', 0), member('elara', 1, { muted: true })],
			'manual'
		);
		expect(planGroupSpeakers(group, [], 'elara')).toEqual(['elara']);
		expect(planGroupSpeakers(chat([member('lila', 0), member('elara', 1)]), [], 'elara')).toEqual([
			'elara'
		]);
	});

	test('round plans every non-muted member once in cast order', () => {
		const group = chat([
			member('lila', 0),
			member('elara', 1, { muted: true }),
			member('ivy', 2)
		]);
		expect(planGroupSpeakers(group, [], 'round')).toEqual(['lila', 'ivy']);
	});

	test('an all-muted group has no plan, and a single chat never has one', () => {
		const muted = chat([member('lila', 0, { muted: true }), member('elara', 1, { muted: true })]);
		expect(planGroupSpeakers(muted, [], null)).toEqual([]);
		expect(planGroupSpeakers(muted, [], 'round')).toEqual([]);
		expect(planGroupSpeakers(chat([member('lila', 0)], null), [], 'lila')).toEqual([]);
	});

	test('speaker attribution reads only assistant turns with a stored speaker', () => {
		const user: Message = { ...answer('u'), role: 'user', speakerCharacterId: null };
		expect(lastGroupSpeakerId([user, answer('a', 'lila')])).toBe('lila');
		expect(lastGroupSpeakerId([user])).toBeNull();
	});
});

describe('replace removal counts', () => {
	const row = (
		id: string,
		role: 'user' | 'assistant',
		parentId: string | null,
		speaker?: string
	): Message => ({ ...answer(id, speaker), role, parentId });

	test('a group user Replace counts only replies from the generated speaker', () => {
		const group = chat([member('lila', 0), member('elara', 1)], 'manual');
		const user = row('u', 'user', null);
		const lila = row('l1', 'assistant', 'u', 'lila');
		const lilaTail = row('l1-tail', 'assistant', 'l1', 'lila');
		const lilaAlt = row('l2', 'assistant', 'u', 'lila');
		const elara = row('e1', 'assistant', 'u', 'elara');
		const all = [user, lila, lilaTail, lilaAlt, elara];

		expect(replaceRemovalFor(group, all, user, 'lila')).toEqual({
			messages: 3,
			branches: 2,
			following: 3
		});
		expect(replaceRemovalFor(group, all, user, 'elara')).toEqual({
			messages: 1,
			branches: 1,
			following: 1
		});
		expect(replaceRemovalFor(group, all, lila, 'lila')).toEqual({
			messages: 2,
			branches: 1,
			following: 1
		});
		// Manual without a one-time choice has no target yet; the resolved speaker override
		// supplies the exact count instead of counting every branch.
		expect(replaceRemovalFor(group, all, user, null)).toEqual({
			messages: 0,
			branches: 0,
			following: 0
		});
		expect(replaceRemovalFor(group, all, user, null, 'lila')).toEqual({
			messages: 3,
			branches: 2,
			following: 3
		});
	});

	test('a leaf assistant Replace removes no following turns', () => {
		const group = chat([member('lila', 0), member('elara', 1)]);
		const single = chat([], null);
		const user = row('u', 'user', null);
		const reply = row('r', 'assistant', 'u', 'lila');
		const groupLeaf = replaceRemovalFor(group, [user, reply], reply, 'lila');
		const singleLeaf = replaceRemovalFor(single, [user, reply], reply, null);
		expect(groupLeaf).toEqual({ messages: 1, branches: 0, following: 0 });
		expect(singleLeaf).toEqual({ messages: 1, branches: 0, following: 0 });
		expect(replaceNeedsConfirm(group, groupLeaf)).toBe(true);
		expect(replaceNeedsConfirm(single, singleLeaf)).toBe(false);
	});

	test('a single chat user Replace keeps counting every reply below', () => {
		const single = chat([], null);
		const user = row('u', 'user', null);
		const replyA = row('a', 'assistant', 'u');
		const replyB = row('b', 'assistant', 'u');
		const grandchild = row('g', 'assistant', 'a');
		expect(replaceRemovalFor(single, [user, replyA, replyB, grandchild], user, null)).toEqual({
			messages: 3,
			branches: 2,
			following: 3
		});
	});
});
