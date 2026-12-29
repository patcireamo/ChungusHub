/**
 * Group chat data rules, against the REAL server database (bun:sqlite).
 *
 * Covers the group storage contract: creating a group with its ordered
 * cast, editing it under a revision guard, appending messages with speaker attribution,
 * duplication, version binding and deletion rules.
 *
 * CHUNGUS_DATA_DIR is pinned to a throwaway dir before the first db call, so these tests
 * never touch real user-data.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dataDir: string;
let serverDb: any;
let clock = 1_700_000_000_000;

beforeAll(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'chungus-groupchat-'));
	process.env.CHUNGUS_DATA_DIR = dataDir;
	({ serverDb } = await import('./db'));
	// One handle per process, bound on first use (see server/db.ts). Release whatever an
	// earlier file left open so this file's first db call binds to the dir above.
	serverDb.closeForTests();
});

afterAll(() => {
	// Release before deleting: statements against an unlinked file fail for the rest of the run.
	serverDb.closeForTests();
	try {
		rmSync(dataDir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
});

function character(name: string, overrides: Record<string, unknown> = {}): string {
	const id = (overrides.id as string | undefined) ?? crypto.randomUUID();
	serverDb.insertLibraryEntry({
		id,
		type: 'character',
		identity: { name },
		data: { traits: {} },
		isFavorite: false,
		createdAt: (clock += 1),
		updatedAt: clock,
		...overrides
	});
	return id;
}

function persona(name = 'Tom'): string {
	const id = crypto.randomUUID();
	serverDb.insertLibraryEntry({
		id,
		type: 'persona',
		identity: { name },
		data: { traits: {} },
		isFavorite: false,
		createdAt: (clock += 1),
		updatedAt: clock
	});
	return id;
}

function addVersion(entryId: string, id: string = crypto.randomUUID(), createdAt = (clock += 1)): string {
	serverDb.insertCharacterVersion({
		id,
		entryId,
		name: id,
		data: { traits: {} },
		createdAt,
		updatedAt: createdAt
	});
	return id;
}

function groupRow(overrides: Record<string, unknown> = {}) {
	return {
		id: crypto.randomUUID(),
		title: 'Group chat',
		createdAt: (clock += 1),
		updatedAt: clock,
		rootMessageId: null,
		activeLeafId: null,
		canonLeafId: null,
		settings: null,
		characterId: null,
		characterVersionId: null,
		isFavorite: false,
		featureState: null,
		groupMode: 'rotate',
		...overrides
	};
}

function singleRow(overrides: Record<string, unknown> = {}) {
	return {
		id: crypto.randomUUID(),
		title: 'Single chat',
		createdAt: (clock += 1),
		updatedAt: clock,
		rootMessageId: null,
		activeLeafId: null,
		canonLeafId: null,
		settings: null,
		characterId: null,
		characterVersionId: null,
		isFavorite: false,
		featureState: null,
		...overrides
	};
}

function messageRow(chatId: string, overrides: Record<string, unknown> = {}) {
	return {
		id: crypto.randomUUID(),
		chatId,
		parentId: null,
		role: 'user',
		content: 'a message',
		personaId: null,
		branchLabel: null,
		thinking: null,
		attachments: null,
		createdAt: (clock += 1),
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
		siblingIndex: 0,
		speakerCharacterId: null,
		speakerName: null,
		...overrides
	};
}

/** Create distinct characters with the given display names and a group around them. */
function makeGroup(names: string[], overrides: Record<string, unknown> = {}) {
	const characterIds = names.map((name) => character(name));
	const chat = groupRow(overrides);
	serverDb.insertGroupChat(chat, characterIds);
	return { chatId: chat.id as string, characterIds };
}

/** The ordered cast of a chat, or an empty list when a read leaves it out. */
function membersOf(chatId: string): any[] {
	return ((serverDb.getChat(chatId) as any)?.groupMembers ?? []) as any[];
}

/** Raw membership rows for schema-level checks no public read exposes. */
function memberRows(chatId: string): { chat_id: string; character_id: string }[] {
	const raw = new Database(join(dataDir, 'chungushub.db'), { readonly: true });
	try {
		return raw.query('SELECT chat_id, character_id FROM chat_group_members WHERE chat_id = ?').all(chatId) as {
			chat_id: string;
			character_id: string;
		}[];
	} finally {
		raw.close();
	}
}

describe('group chat storage', () => {
	test('a group lands with its ordered cast, labels, version seeds and feature state', () => {
		const lilaFirst = crypto.randomUUID();
		const lilaDefault = crypto.randomUUID();
		const lila = character('Lila', { defaultVersionId: lilaDefault });
		addVersion(lila, lilaFirst, 100);
		addVersion(lila, lilaDefault, 200);
		const elara = character('Elara');
		const elaraFirst = addVersion(elara, undefined, 50);
		const ivy = character('Ivy');
		const chat = groupRow({ featureState: '{"persona":"p1","preset":"preset-1"}' });

		serverDb.insertGroupChat(chat, [lila, elara, ivy]);

		const stored = serverDb.getChat(chat.id) as any;
		expect(stored.groupMode).toBe('rotate');
		expect(typeof stored.groupRev).toBe('number');
		expect(stored.characterId ?? null).toBeNull();
		expect(stored.characterVersionId ?? null).toBeNull();
		expect(stored.featureState).toBe('{"persona":"p1","preset":"preset-1"}');
		expect(stored.groupMembers.map((m: any) => m.characterId)).toEqual([lila, elara, ivy]);
		expect(stored.groupMembers.map((m: any) => m.label)).toEqual(['Lila', 'Elara', 'Ivy']);
		expect(stored.groupMembers.map((m: any) => m.characterVersionId)).toEqual([
			lilaDefault,
			elaraFirst,
			null
		]);
		expect(stored.groupMembers.every((m: any) => m.muted === false)).toBe(true);
		const positions = stored.groupMembers.map((m: any) => m.position);
		expect([...positions].sort((a: number, b: number) => a - b)).toEqual(positions);

		const listed = (serverDb.getAllChats() as any[]).find((c) => c.id === chat.id);
		expect(listed.groupMode).toBe('rotate');
		expect(listed.groupMembers.map((m: any) => m.characterId)).toEqual([lila, elara, ivy]);

		const delta = serverDb.getMessagesDelta(chat.id, null) as any;
		expect(delta.chat.groupMode).toBe('rotate');
		expect(delta.chat.groupMembers.map((m: any) => m.characterId)).toEqual([lila, elara, ivy]);
	});

	test('single chats stay group-less and keep their own character binding', () => {
		const char = character('Solo');
		const chat = singleRow({ characterId: char });
		serverDb.insertChat(chat);
		const msg = messageRow(chat.id, { role: 'assistant', content: 'Hello.' });
		serverDb.insertMessage(msg);

		const stored = serverDb.getChat(chat.id) as any;
		expect(stored.characterId).toBe(char);
		expect(stored.groupMode ?? null).toBeNull();
		expect(stored.groupRev ?? 0).toBe(0);
		expect(stored.groupMembers ?? []).toEqual([]);
		const listed = (serverDb.getAllChats() as any[]).find((c) => c.id === chat.id);
		expect(listed.groupMode ?? null).toBeNull();
		expect(listed.groupMembers ?? []).toEqual([]);
		const storedMsg = serverDb.getMessage(msg.id) as any;
		expect(storedMsg.speakerCharacterId ?? null).toBeNull();
		expect(storedMsg.speakerName ?? null).toBeNull();
	});

	test('same-named characters get distinct labels that follow the character, not the position', () => {
		const first = character('Alex');
		const second = character('Alex');
		const chat = groupRow();
		serverDb.insertGroupChat(chat, [first, second]);

		const created = membersOf(chat.id);
		expect(created.map((m) => m.label)).toEqual(['Alex', 'Alex (2)']);

		const rev = (serverDb.getChat(chat.id) as any).groupRev;
		serverDb.updateChatGroup(chat.id, rev, 'manual', [
			{ characterId: second, muted: true },
			{ characterId: first, muted: false }
		]);

		const reordered = membersOf(chat.id);
		expect(reordered.map((m) => m.characterId)).toEqual([second, first]);
		expect(reordered.map((m) => m.label)).toEqual(['Alex (2)', 'Alex']);
		expect(reordered.map((m) => m.muted)).toEqual([true, false]);
		expect((serverDb.getChat(chat.id) as any).groupMode).toBe('manual');
	});
});

describe('group chat conflicts', () => {
	test('creating a group needs at least two distinct existing characters and leaves nothing on refusal', () => {
		const solo = character('Solo');
		const other = character('Other');
		const person = persona('Tom');
		const unknown = crypto.randomUUID();

		const refused: [string, string[]][] = [
			['one character', [solo]],
			['no characters', []],
			['duplicate ids', [solo, solo]],
			['unknown id', [solo, unknown]],
			['persona id', [solo, person]]
		];
		for (const [label, ids] of refused) {
			const chat = groupRow({ title: `Refused: ${label}` });
			expect(() => serverDb.insertGroupChat(chat, ids), label).toThrow();
			expect(serverDb.getChat(chat.id), label).toBeNull();
		}

		// The failed attempts did not touch the valid characters either.
		expect(serverDb.getLibraryEntry(other)).not.toBeNull();
	});

	test('updateChatGroup refuses a stale revision and leaves the cast untouched', () => {
		const { chatId, characterIds } = makeGroup(['Lila', 'Elara']);
		const before = serverDb.getChat(chatId) as any;

		expect(() =>
			serverDb.updateChatGroup(chatId, before.groupRev - 1, 'manual', [
				{ characterId: characterIds[1], characterVersionId: null, muted: true },
				{ characterId: characterIds[0], characterVersionId: null, muted: true }
			])
		).toThrow();

		const after = serverDb.getChat(chatId) as any;
		expect(after.groupMode).toBe(before.groupMode);
		expect(after.groupRev).toBe(before.groupRev);
		expect(after.groupMembers).toEqual(before.groupMembers);

		// A successful edit moves the revision, so the old one is a conflict from then on.
		serverDb.updateChatGroup(chatId, before.groupRev, 'manual', [
			{ characterId: characterIds[0], characterVersionId: null, muted: false },
			{ characterId: characterIds[1], characterVersionId: null, muted: true }
		]);
		const bumped = serverDb.getChat(chatId) as any;
		expect(bumped.groupRev).toBeGreaterThan(before.groupRev);
		expect(() =>
			serverDb.updateChatGroup(chatId, before.groupRev, 'rotate', [
				{ characterId: characterIds[0], characterVersionId: null, muted: false },
				{ characterId: characterIds[1], characterVersionId: null, muted: false }
			])
		).toThrow();
		expect((serverDb.getChat(chatId) as any).groupMembers).toEqual(bumped.groupMembers);
	});

	test('updateChatGroup validates membership, order and version ownership without partial writes', () => {
		const lila = character('Lila');
		const elara = character('Elara');
		const other = character('Other');
		const foreignVersion = addVersion(other);
		const chat = groupRow();
		serverDb.insertGroupChat(chat, [lila, elara]);
		const before = serverDb.getChat(chat.id) as any;

		const invalid: [string, any[]][] = [
			[
				'duplicate ids',
				[
					{ characterId: lila, characterVersionId: null, muted: false },
					{ characterId: lila, characterVersionId: null, muted: true }
				]
			],
			['unknown character', [{ characterId: crypto.randomUUID(), characterVersionId: null, muted: false }]],
			['persona member', [{ characterId: persona('Tom'), characterVersionId: null, muted: false }]],
			[
				'version from another character',
				[
					{ characterId: lila, characterVersionId: foreignVersion, muted: false },
					{ characterId: elara, characterVersionId: null, muted: false }
				]
			],
			[
				'unknown version',
				[
					{ characterId: lila, characterVersionId: crypto.randomUUID(), muted: false },
					{ characterId: elara, characterVersionId: null, muted: false }
				]
			]
		];
		for (const [label, members] of invalid) {
			expect(
				() => serverDb.updateChatGroup(chat.id, before.groupRev, 'manual', members),
				label
			).toThrow();
			const after = serverDb.getChat(chat.id) as any;
			expect(after.groupMode, label).toBe(before.groupMode);
			expect(after.groupRev, label).toBe(before.groupRev);
			expect(after.groupMembers, label).toEqual(before.groupMembers);
		}
	});

	test('appendGroupMessage refuses a stale leaf or group revision and writes nothing', () => {
		const { chatId } = makeGroup(['Lila', 'Elara']);
		const chat0 = serverDb.getChat(chatId) as any;
		const first = messageRow(chatId, { role: 'user', content: 'Who has the key?' });
		serverDb.appendGroupMessage(first, null, chat0.groupRev);
		const afterFirst = serverDb.getChat(chatId) as any;
		const revAfterFirst = (serverDb.getMessagesDelta(chatId, null) as any).rev;

		const staleLeaf = messageRow(chatId, {
			parentId: afterFirst.activeLeafId,
			role: 'assistant',
			content: 'stale leaf'
		});
		expect(() => serverDb.appendGroupMessage(staleLeaf, null, afterFirst.groupRev)).toThrow();
		expect(serverDb.getMessage(staleLeaf.id)).toBeNull();
		expect(serverDb.getMessagesByChat(chatId)).toHaveLength(1);
		expect((serverDb.getChat(chatId) as any).activeLeafId).toBe(first.id);
		expect((serverDb.getMessagesDelta(chatId, null) as any).rev).toBe(revAfterFirst);

		// Changing the cast bumps group_rev, so an append armed before that edit is refused.
		const oldRev = afterFirst.groupRev;
		serverDb.updateChatGroup(
			chatId,
			oldRev,
			'manual',
			afterFirst.groupMembers.map((m: any) => ({
				characterId: m.characterId,
				characterVersionId: m.characterVersionId,
				muted: m.muted
			}))
		);
		const staleCast = messageRow(chatId, {
			parentId: first.id,
			role: 'assistant',
			content: 'stale cast'
		});
		expect(() => serverDb.appendGroupMessage(staleCast, first.id, oldRev)).toThrow();
		expect(serverDb.getMessage(staleCast.id)).toBeNull();
		expect((serverDb.getChat(chatId) as any).activeLeafId).toBe(first.id);
		expect((serverDb.getMessagesDelta(chatId, null) as any).rev).toBe(revAfterFirst);
	});
});

describe('group chat protection rules', () => {
	test('updateChat cannot change the group mode, revision, cast or character binding', () => {
		const { chatId, characterIds } = makeGroup(['Lila', 'Elara']);
		const before = serverDb.getChat(chatId) as any;

		try {
			serverDb.updateChat({
				id: chatId,
				groupMode: 'manual',
				groupRev: before.groupRev + 50,
				groupMembers: [
					{
						characterId: characterIds[0],
						characterVersionId: null,
						position: 0,
						muted: true,
						label: 'Hacked'
					}
				],
				characterId: characterIds[0],
				characterVersionId: null,
				title: 'Renamed group'
			});
		} catch {
			// Refusing the generic path outright is equally valid.
		}

		const after = serverDb.getChat(chatId) as any;
		expect(after.groupMode).toBe(before.groupMode);
		expect(after.groupRev).toBe(before.groupRev);
		expect(after.groupMembers).toEqual(before.groupMembers);
		expect(after.characterId ?? null).toBeNull();
		expect(after.characterVersionId ?? null).toBeNull();
	});

	test('insertMessage cannot attach speaker fields to a user turn', () => {
		const { chatId, characterIds } = makeGroup(['Lila', 'Elara']);
		const injected = messageRow(chatId, {
			role: 'user',
			content: 'sneaky attribution',
			speakerCharacterId: characterIds[0],
			speakerName: 'Lila'
		});

		let threw = false;
		try {
			serverDb.insertMessage(injected);
		} catch {
			threw = true;
		}
		if (!threw) {
			const stored = serverDb.getMessage(injected.id) as any;
			expect(stored).not.toBeNull();
			expect(stored.speakerCharacterId ?? null).toBeNull();
			expect(stored.speakerName ?? null).toBeNull();
		}
	});

	test('a version pinned by a group member cannot be deleted', () => {
		const pinned = character('Pinned');
		const pinnedVersion = addVersion(pinned);
		const other = character('Other');
		const chat = groupRow();
		serverDb.insertGroupChat(chat, [pinned, other]);

		expect(() => serverDb.deleteCharacterVersion(pinnedVersion)).toThrow();
		expect(serverDb.getCharacterVersion(pinnedVersion)).not.toBeNull();

		// Once no member pins it any more, the delete is allowed.
		const before = serverDb.getChat(chat.id) as any;
		const otherVersion = before.groupMembers.find((m: any) => m.characterId === other)?.characterVersionId ?? null;
		serverDb.updateChatGroup(chat.id, before.groupRev, 'rotate', [
			{ characterId: other, characterVersionId: otherVersion, muted: false }
		]);
		expect(() => serverDb.deleteCharacterVersion(pinnedVersion)).not.toThrow();
		expect(serverDb.getCharacterVersion(pinnedVersion)).toBeNull();
	});
});

describe('group chat messages and attribution', () => {
	test('appendGroupMessage moves the leaf, seeds the root and stores speaker attribution', () => {
		const { chatId, characterIds } = makeGroup(['Lila', 'Elara']);
		const chat0 = serverDb.getChat(chatId) as any;
		const user = messageRow(chatId, { role: 'user', content: 'Who has the key?' });

		serverDb.appendGroupMessage(user, null, chat0.groupRev);

		const chat1 = serverDb.getChat(chatId) as any;
		expect(chat1.rootMessageId).toBe(user.id);
		expect(chat1.activeLeafId).toBe(user.id);
		const storedUser = serverDb.getMessage(user.id) as any;
		expect(storedUser.speakerCharacterId ?? null).toBeNull();
		expect(storedUser.speakerName ?? null).toBeNull();

		const reply = messageRow(chatId, {
			parentId: user.id,
			role: 'assistant',
			content: 'I gave it to Elara.',
			speakerCharacterId: characterIds[0],
			speakerName: 'Lila'
		});
		serverDb.appendGroupMessage(reply, user.id, chat1.groupRev);

		const chat2 = serverDb.getChat(chatId) as any;
		expect(chat2.activeLeafId).toBe(reply.id);
		expect(chat2.rootMessageId).toBe(user.id);
		const storedReply = serverDb.getMessage(reply.id) as any;
		expect(storedReply.speakerCharacterId).toBe(characterIds[0]);
		expect(storedReply.speakerName).toBe('Lila');

		const fetched = (serverDb.getMessagesByChat(chatId) as any[]).find((m) => m.id === reply.id);
		expect(fetched.speakerCharacterId).toBe(characterIds[0]);
		expect(fetched.speakerName).toBe('Lila');
	});

	test('appending advances the message delta and carries the chat cast with it', () => {
		const { chatId, characterIds } = makeGroup(['Lila', 'Elara']);
		const base = serverDb.getMessagesDelta(chatId, null) as any;
		const user = messageRow(chatId, { role: 'user', content: 'Hello.' });
		serverDb.appendGroupMessage(user, null, (serverDb.getChat(chatId) as any).groupRev);

		const next = serverDb.getMessagesDelta(chatId, base.rev) as any;
		expect(next.rev).toBeGreaterThan(base.rev);
		expect(next.full).toBe(false);
		expect(next.upserts.map((m: any) => m.id)).toEqual([user.id]);
		expect(next.deletedIds).toEqual([]);
		expect(next.chat.activeLeafId).toBe(user.id);
		expect(next.chat.groupMembers.map((m: any) => m.characterId)).toEqual(characterIds);
	});
});

describe('group chat duplication', () => {
	test('duplicateChat copies mode, ordered cast, settings and speaker attribution', () => {
		const { chatId, characterIds } = makeGroup(['Lila', 'Elara'], {
			featureState: '{"persona":"p1"}',
			settings: { model: 'model-1' }
		});
		const created = serverDb.getChat(chatId) as any;
		serverDb.updateChatGroup(chatId, created.groupRev, 'manual', [
			{
				characterId: characterIds[1],
				characterVersionId: created.groupMembers[1].characterVersionId,
				muted: true
			},
			{
				characterId: characterIds[0],
				characterVersionId: created.groupMembers[0].characterVersionId,
				muted: false
			}
		]);
		const withCast = serverDb.getChat(chatId) as any;
		const user = messageRow(chatId, { role: 'user', content: 'Who?' });
		serverDb.appendGroupMessage(user, null, withCast.groupRev);
		const afterUser = serverDb.getChat(chatId) as any;
		const reply = messageRow(chatId, {
			parentId: user.id,
			role: 'assistant',
			content: 'I do.',
			speakerCharacterId: characterIds[0],
			speakerName: afterUser.groupMembers.find((m: any) => m.characterId === characterIds[0]).label
		});
		serverDb.appendGroupMessage(reply, user.id, afterUser.groupRev);
		const source = serverDb.getChat(chatId) as any;

		const copyId = serverDb.duplicateChat({ chatId, title: 'Copy', includeMemory: false });
		const copy = serverDb.getChat(copyId) as any;

		expect(copy.id).not.toBe(chatId);
		expect(copy.groupMode).toBe('manual');
		expect(copy.featureState).toBe('{"persona":"p1"}');
		expect(copy.settings).toEqual({ model: 'model-1' });
		expect(copy.groupMembers.map((m: any) => m.characterId)).toEqual(
			source.groupMembers.map((m: any) => m.characterId)
		);
		expect(
			copy.groupMembers.map((m: any) => ({
				label: m.label,
				muted: m.muted,
				characterVersionId: m.characterVersionId
			}))
		).toEqual(
			source.groupMembers.map((m: any) => ({
				label: m.label,
				muted: m.muted,
				characterVersionId: m.characterVersionId
			}))
		);

		const copiedMessages = serverDb.getMessagesByChat(copyId) as any[];
		const copiedReply = copiedMessages.find((m) => m.role === 'assistant');
		const copiedUser = copiedMessages.find((m) => m.role === 'user');
		expect(copiedReply.speakerCharacterId).toBe(characterIds[0]);
		expect(copiedReply.speakerName).toBe('Lila');
		expect(copiedUser.speakerCharacterId ?? null).toBeNull();
		expect(copiedUser.speakerName ?? null).toBeNull();
		expect(copiedMessages.some((m) => m.id === user.id || m.id === reply.id)).toBe(false);
	});

	test('identical transcripts with different speakers are not grouped as twins', () => {
		const speakerLila = character('Lila');
		const speakerElara = character('Elara');
		const shared = crypto.randomUUID();

		const seed = (speaker: 'lila' | 'elara'): string => {
			const chat = groupRow({ title: `Hash ${speaker} ${shared}` });
			serverDb.insertGroupChat(chat, [speakerLila, speakerElara]);
			const user = messageRow(chat.id, { role: 'user', content: `Question ${shared}` });
			serverDb.appendGroupMessage(user, null, (serverDb.getChat(chat.id) as any).groupRev);
			const afterUser = serverDb.getChat(chat.id) as any;
			const reply = messageRow(chat.id, {
				parentId: user.id,
				role: 'assistant',
				content: `Answer ${shared}`,
				speakerCharacterId: speaker === 'lila' ? speakerLila : speakerElara,
				speakerName: speaker === 'lila' ? 'Lila' : 'Elara'
			});
			serverDb.appendGroupMessage(reply, user.id, afterUser.groupRev);
			return chat.id;
		};

		const lilaTwinA = seed('lila');
		const elaraChat = seed('elara');
		const lilaTwinB = seed('lila');
		const groups = serverDb.getChatContentGroups() as Record<string, string>;

		expect(groups[lilaTwinA]).toBeDefined();
		expect(groups[lilaTwinA]).toBe(groups[lilaTwinB]);
		expect(groups[elaraChat]).toBeUndefined();
	});
});

describe('group chat versions', () => {
	test('updateChatGroup seeds missing versions and honours an explicitly chosen one', () => {
		const lilaFirst = crypto.randomUUID();
		const lilaDefault = crypto.randomUUID();
		const lila = character('Lila', { defaultVersionId: lilaDefault });
		addVersion(lila, lilaFirst, 100);
		addVersion(lila, lilaDefault, 200);
		const elara = character('Elara');
		const ivyVersion = crypto.randomUUID();
		const ivy = character('Ivy', { defaultVersionId: ivyVersion });
		addVersion(ivy, ivyVersion, 300);

		const chat = groupRow();
		serverDb.insertGroupChat(chat, [lila, elara]);
		const before = serverDb.getChat(chat.id) as any;

		serverDb.updateChatGroup(chat.id, before.groupRev, 'manual', [
			{ characterId: lila, muted: false },
			{ characterId: elara, muted: false },
			{ characterId: ivy, muted: false }
		]);
		const seeded = serverDb.getChat(chat.id) as any;
		expect(seeded.groupMembers.map((m: any) => m.characterVersionId)).toEqual([
			lilaDefault,
			null,
			ivyVersion
		]);

		serverDb.updateChatGroup(chat.id, seeded.groupRev, 'rotate', [
			{ characterId: lila, characterVersionId: lilaFirst, muted: false },
			{ characterId: ivy, characterVersionId: ivyVersion, muted: false }
		]);
		const explicit = serverDb.getChat(chat.id) as any;
		expect(explicit.groupMembers.map((m: any) => m.characterId)).toEqual([lila, ivy]);
		expect(explicit.groupMembers.map((m: any) => m.characterVersionId)).toEqual([
			lilaFirst,
			ivyVersion
		]);
	});

	test('pinUnpinnedChatsToVersion binds unbound group members and bumps the affected group revision', () => {
		const unbound = character('Unbound');
		const bound = character('Bound');
		const boundVersion = addVersion(bound);
		const chat = groupRow();
		serverDb.insertGroupChat(chat, [unbound, bound]);
		const before = serverDb.getChat(chat.id) as any;
		expect(before.groupMembers.find((m: any) => m.characterId === unbound).characterVersionId).toBeNull();
		expect(before.groupMembers.find((m: any) => m.characterId === bound).characterVersionId).toBe(
			boundVersion
		);

		const baseline = addVersion(unbound);
		serverDb.pinUnpinnedChatsToVersion(unbound, baseline);

		const after = serverDb.getChat(chat.id) as any;
		expect(after.groupMembers.find((m: any) => m.characterId === unbound).characterVersionId).toBe(
			baseline
		);
		expect(after.groupMembers.find((m: any) => m.characterId === bound).characterVersionId).toBe(
			boundVersion
		);
		expect(after.groupRev).toBeGreaterThan(before.groupRev);
	});
});

describe('group chat deletion', () => {
	test('deleting a chat removes its memberships and leaves the library characters alone', () => {
		const { chatId, characterIds } = makeGroup(['Lila', 'Elara']);
		expect(memberRows(chatId)).toHaveLength(2);

		serverDb.deleteChat(chatId);

		expect(serverDb.getChat(chatId)).toBeNull();
		expect(memberRows(chatId)).toEqual([]);
		expect(serverDb.getLibraryEntry(characterIds[0])).not.toBeNull();
		expect(serverDb.getLibraryEntry(characterIds[1])).not.toBeNull();
	});

	test('deleting a card removes only its memberships, bumps affected revisions and keeps history readable', () => {
		const lila = character('Lila');
		const elara = character('Elara');
		const ivy = character('Ivy');
		const chat = groupRow();
		serverDb.insertGroupChat(chat, [lila, elara, ivy]);
		const otherGroup = groupRow();
		serverDb.insertGroupChat(otherGroup, [elara, ivy]);

		const live = serverDb.getChat(chat.id) as any;
		const user = messageRow(chat.id, { role: 'user', content: 'Who has the key?' });
		serverDb.appendGroupMessage(user, null, live.groupRev);
		const afterUser = serverDb.getChat(chat.id) as any;
		const reply = messageRow(chat.id, {
			parentId: user.id,
			role: 'assistant',
			content: 'I gave it to Elara.',
			speakerCharacterId: lila,
			speakerName: 'Lila'
		});
		serverDb.appendGroupMessage(reply, user.id, afterUser.groupRev);
		const beforeDelete = serverDb.getChat(chat.id) as any;
		const otherBefore = serverDb.getChat(otherGroup.id) as any;

		serverDb.deleteLibraryEntry(lila);

		expect(serverDb.getLibraryEntry(lila)).toBeNull();
		const afterDelete = serverDb.getChat(chat.id) as any;
		expect(afterDelete).not.toBeNull();
		expect(afterDelete.groupMode).toBe(beforeDelete.groupMode);
		expect(afterDelete.groupMembers.map((m: any) => m.characterId)).toEqual([elara, ivy]);
		expect(afterDelete.groupMembers.map((m: any) => m.label)).toEqual(['Elara', 'Ivy']);
		expect(afterDelete.groupRev).toBeGreaterThan(beforeDelete.groupRev);

		const otherAfter = serverDb.getChat(otherGroup.id) as any;
		expect(otherAfter.groupRev).toBe(otherBefore.groupRev);
		expect(otherAfter.groupMembers.map((m: any) => m.characterId)).toEqual([elara, ivy]);

		const storedReply = serverDb.getMessage(reply.id) as any;
		expect(storedReply.speakerCharacterId).toBe(lila);
		expect(storedReply.speakerName).toBe('Lila');
		expect(serverDb.getLibraryEntry(elara)).not.toBeNull();
		expect(serverDb.getLibraryEntry(ivy)).not.toBeNull();

		serverDb.deleteLibraryEntry(elara);
		serverDb.deleteLibraryEntry(ivy);

		const empty = serverDb.getChat(chat.id) as any;
		expect(empty).not.toBeNull();
		expect(empty.groupMode).toBe(beforeDelete.groupMode);
		expect(empty.groupMembers).toEqual([]);
		expect(empty.groupRev).toBeGreaterThan(afterDelete.groupRev);
		const delta = serverDb.getMessagesDelta(chat.id, null) as any;
		expect(delta.chat.groupMode).toBe(beforeDelete.groupMode);
		expect(delta.chat.groupMembers).toEqual([]);
		expect(delta.messages.map((m: any) => m.id)).toEqual(expect.arrayContaining([user.id, reply.id]));
		const survivingReply = serverDb.getMessage(reply.id) as any;
		expect(survivingReply.speakerCharacterId).toBe(lila);
		expect(survivingReply.speakerName).toBe('Lila');
	});
});
