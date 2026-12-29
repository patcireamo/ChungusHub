/**
 * Assistant + group chats, against the REAL server database (bun:sqlite) in a throwaway dir.
 * Covers cast reads, per-message group speakers, group lorebooks, ambiguous character targets
 * on steering writes, and version delete protection for group memberships.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dataDir: string;
let serverDb: any;
let dispatch: typeof import('./index')['dispatch'];
let previewCall: typeof import('./index')['previewCall'];
let getEntity: typeof import('./index')['getEntity'];
let describeMessage: typeof import('./chat-reads')['describeMessage'];
let assistantSystemPrompt: typeof import('../systemPrompt')['assistantSystemPrompt'];
let groups: Set<string>;
let clock = 1_700_000_000_000;

const ids = {
	lila: 'char-lila',
	elara: 'char-elara',
	bookP1: 'book-lila-p1',
	bookP2: 'book-lila-p2',
	bookElara: 'book-elara',
	lilaP1: 'ver-lila-p1',
	lilaP2: 'ver-lila-p2',
	elaraP1: 'ver-elara-p1',
	persona: 'persona-hero',
	chat: 'chat-group',
	user: 'm-user',
	lilaMsg: 'm-lila',
	elaraMsg: 'm-elara'
};

function ctx() {
	return { permissions: { groups }, broadcast: () => {} };
}

async function call(name: string, args: Record<string, unknown>) {
	const out = await dispatch(name, args, ctx());
	return { ui: out.uiResult as Record<string, any>, msg: JSON.parse(out.toolMessage) as Record<string, any> };
}

function insertBook(id: string, name: string, global = false) {
	serverDb.insertLorebook({
		id,
		name,
		global,
		scanDepth: null,
		recursiveScanning: null,
		maxRecursionSteps: null,
		caseSensitive: null,
		matchWholeWords: null,
		entries: [],
		extensions: {},
		createdAt: (clock += 1),
		updatedAt: clock
	});
}

function insertCharacter(
	id: string,
	name: string,
	description: string,
	books: string[],
	extra: Record<string, unknown> = {}
) {
	serverDb.insertLibraryEntry({
		id,
		type: 'character',
		identity: { name, tags: [] },
		data: { traits: { description, background: '' }, lorebookIds: books },
		isFavorite: false,
		createdAt: (clock += 1),
		updatedAt: clock,
		...extra
	});
}

function insertVersion(id: string, entryId: string, name: string, description: string, books: string[]) {
	serverDb.insertCharacterVersion({
		id,
		entryId,
		name,
		data: { traits: { description, background: '' }, lorebookIds: books },
		createdAt: (clock += 1),
		updatedAt: clock
	});
}

beforeAll(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'chungus-assistant-group-'));
	process.env.CHUNGUS_DATA_DIR = dataDir;
	({ serverDb } = await import('../../db'));
	serverDb.closeForTests();
	const index = await import('./index');
	dispatch = index.dispatch;
	previewCall = index.previewCall;
	getEntity = index.getEntity;
	describeMessage = (await import('./chat-reads')).describeMessage;
	assistantSystemPrompt = (await import('../systemPrompt')).assistantSystemPrompt;
	const groupsModule = await import('./groups');
	groups = new Set(groupsModule.CAPABILITY_GROUPS.map((g: any) => g.id));

	insertBook(ids.bookP1, 'Lila P1 Book');
	insertBook(ids.bookP2, 'Lila P2 Book');
	insertBook(ids.bookElara, 'Elara Book');
	serverDb.insertLibraryEntry({
		id: ids.persona,
		type: 'persona',
		identity: { name: 'Hero', tags: [] },
		data: { traits: { description: 'The hero', background: '' } },
		isFavorite: false,
		createdAt: (clock += 1),
		updatedAt: clock
	});
	insertCharacter(ids.lila, 'Lila', 'Lila live card', [ids.bookP2], {
		defaultVersionId: ids.lilaP1,
		activeVersionId: ids.lilaP2
	});
	insertVersion(ids.lilaP1, ids.lila, 'P1', 'Lila pinned card', [ids.bookP1]);
	insertVersion(ids.lilaP2, ids.lila, 'P2', 'Lila live card', [ids.bookP2]);
	insertCharacter(ids.elara, 'Elara', 'Elara live card', [ids.bookElara], {
		defaultVersionId: ids.elaraP1,
		activeVersionId: ids.elaraP1
	});
	insertVersion(ids.elaraP1, ids.elara, 'E1', 'Elara pinned card', [ids.bookElara]);
	serverDb.insertGroupChat(
		{
			id: ids.chat,
			title: 'Key Hunt',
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
			groupMode: 'rotate'
		},
		[ids.lila, ids.elara]
	);
	serverDb.appendGroupMessage(
		{
			id: ids.user,
			chatId: ids.chat,
			parentId: null,
			role: 'user',
			content: 'Who has the secret key?',
			personaId: ids.persona,
			createdAt: (clock += 1),
			siblingIndex: 0
		},
		null,
		0
	);
	serverDb.appendGroupMessage(
		{
			id: ids.lilaMsg,
			chatId: ids.chat,
			parentId: ids.user,
			role: 'assistant',
			content: 'Lila has the secret key.',
			speakerCharacterId: ids.lila,
			createdAt: (clock += 1),
			siblingIndex: 0
		},
		ids.user,
		0
	);
	serverDb.appendGroupMessage(
		{
			id: ids.elaraMsg,
			chatId: ids.chat,
			parentId: ids.lilaMsg,
			role: 'assistant',
			content: 'Elara guards the door.',
			speakerCharacterId: ids.elara,
			createdAt: (clock += 1),
			siblingIndex: 0
		},
		ids.lilaMsg,
		0
	);
});

afterAll(() => {
	serverDb?.closeForTests();
	try {
		rmSync(dataDir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
});

describe('assistant prompt and data model know groups', () => {
	test('system prompt no longer promises one character per chat', () => {
		const prompt = assistantSystemPrompt({
			disabledGroups: [],
			skillIndex: '',
			customInstructions: '',
			budget: { iterations: 1, actions: 1 }
		});
		expect(prompt).not.toMatch(/bound to exactly one character/i);
		expect(prompt).toMatch(/GROUP chat/i);
		expect(prompt).toMatch(/speakerCharacterId/);
		expect(prompt).toMatch(/explicit characterId/);
	});

	test('chat and message entities expose group fields', () => {
		const chatFields = getEntity('chat').fields.map((f: any) => f.key);
		expect(chatFields).toContain('groupMode');
		expect(chatFields).toContain('groupMembers');
		expect(getEntity('chat').describe).not.toMatch(/exactly one character/i);
		const messageFields = getEntity('message').fields.map((f: any) => f.key);
		expect(messageFields).toContain('speakerCharacterId');
		expect(messageFields).toContain('speakerName');
	});
});

describe('chat reads for a group', () => {
	test('read_chat_context returns the ordered cast in full, from pinned versions, with every member book', async () => {
		const { msg } = await call('read_chat_context', { chatId: ids.chat });
		expect(msg.ok).toBe(true);
		expect(msg.character).toBeNull();
		expect(msg.group?.mode).toBe('rotate');
		expect(msg.group?.members).toHaveLength(2);
		const [lila, elara] = msg.group.members;
		expect(lila.label).toBe('Lila');
		expect(lila.characterVersionId).toBe(ids.lilaP1);
		expect(lila.description).toBe('Lila pinned card');
		expect(elara.label).toBe('Elara');
		expect(elara.description).toBe('Elara pinned card');
		expect(msg.lorebooks.map((b: any) => b.id)).toEqual(
			expect.arrayContaining([ids.bookP1, ids.bookElara])
		);
		expect(msg.lorebooks.map((b: any) => b.id)).not.toContain(ids.bookP2);
		expect(msg.personas.map((p: any) => p.name)).toEqual(['Hero']);
	});

	test('read_chat_messages marks each group assistant row with its locked speaker', async () => {
		const { msg } = await call('read_chat_messages', { chatId: ids.chat });
		expect(msg.ok).toBe(true);
		const lila = msg.messages.find((m: any) => m.id === ids.lilaMsg);
		const elara = msg.messages.find((m: any) => m.id === ids.elaraMsg);
		const user = msg.messages.find((m: any) => m.id === ids.user);
		expect(lila.speakerCharacterId).toBe(ids.lila);
		expect(lila.speakerName).toBe('Lila');
		expect(elara.speakerCharacterId).toBe(ids.elara);
		expect(elara.speakerName).toBe('Elara');
		expect(user.speakerName).toBeUndefined();
		expect(user.personaId).toBe(ids.persona);
	});

	test('search_chats and describeMessage name the group speaker', async () => {
		const { msg } = await call('search_chats', { query: 'secret key' });
		expect(msg.ok).toBe(true);
		const hit = msg.matches.find((m: any) => m.messageId === ids.lilaMsg);
		expect(hit?.speakerName).toBe('Lila');
		expect(describeMessage(ids.elaraMsg)?.line).toContain('Elara');
	});
});

describe('add_steering in a group requires a clear figure target', () => {
	test('character scope without characterId is refused and asks for a choice', async () => {
		const { msg } = await call('add_steering', {
			chatId: ids.chat,
			text: 'Speak faster.',
			scope: 'character'
		});
		expect(msg.ok).toBe(false);
		expect(msg.error).toMatch(/characterId/);
		expect(msg.error).toMatch(/Lila/);
		expect(msg.error).toMatch(/Elara/);
		const pv = previewCall(0, 'add_steering', {
			chatId: ids.chat,
			text: 'Speak faster.',
			scope: 'character'
		}, ctx());
		expect(pv.notes.some((n: any) => /Could not preview/.test(n.text) && /characterId/.test(n.text))).toBe(true);
	});

	test('explicit characterId scopes a character note to that member', async () => {
		const { msg } = await call('add_steering', {
			chatId: ids.chat,
			text: 'Lila is wary of the key.',
			scope: 'character',
			characterId: ids.lila
		});
		expect(msg.ok).toBe(true);
		const note = (serverDb.getAllSteeringNotes() as any[]).find((n) => n.id === msg.noteId);
		expect(note.scope).toBe('character');
		expect(note.scopeId).toBe(ids.lila);
	});

	test('version scope uses the chosen member pinned version', async () => {
		const { msg } = await call('add_steering', {
			chatId: ids.chat,
			text: 'P1-only detail.',
			scope: 'version',
			characterId: ids.lila
		});
		expect(msg.ok).toBe(true);
		const note = (serverDb.getAllSteeringNotes() as any[]).find((n) => n.id === msg.noteId);
		expect(note.scope).toBe('version');
		expect(note.scopeId).toBe(ids.lilaP1);
	});

	test('a non-member characterId is refused rather than silently accepted', async () => {
		const { msg } = await call('add_steering', {
			chatId: ids.chat,
			text: 'Wrong target.',
			scope: 'character',
			characterId: ids.persona
		});
		expect(msg.ok).toBe(false);
		expect(msg.error).toMatch(/not a member/i);
	});
});

describe('manage_character_versions protects group-pinned variants', () => {
	test('delete refuses a version pinned by a group member, then succeeds once repinned', async () => {
		const charId = 'char-versioned';
		const v1 = 'ver-versioned-1';
		const v2 = 'ver-versioned-2';
		const otherId = 'char-other';
		const otherV = 'ver-other-1';
		insertCharacter(charId, 'Versioned', 'Version two', [], {
			defaultVersionId: v1,
			activeVersionId: v2
		});
		insertVersion(v1, charId, 'One', 'Version one', []);
		insertVersion(v2, charId, 'Two', 'Version two', []);
		insertCharacter(otherId, 'Other', 'Other card', [], { defaultVersionId: otherV });
		insertVersion(otherV, otherId, 'Only', 'Other card', []);
		const chatId = 'chat-version-group';
		serverDb.insertGroupChat(
			{
				id: chatId,
				title: 'Version Group',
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
				groupMode: 'rotate'
			},
			[charId, otherId]
		);

		const refused = await call('manage_character_versions', {
			characterId: charId,
			action: 'delete',
			versionId: v1
		});
		expect(refused.msg.ok).toBe(false);
		expect(refused.msg.error).toMatch(/pinned/i);

		// Deleting the unpinned version works and leaves the group pin alone.
		const allowed = await call('manage_character_versions', {
			characterId: charId,
			action: 'delete',
			versionId: v2
		});
		expect(allowed.msg.ok).toBe(true);
		expect((serverDb.getChat(chatId) as any).groupMembers.find((m: any) => m.characterId === charId).characterVersionId).toBe(v1);

		// Repin the group member to a fresh version and the old one can go.
		const v3 = 'ver-versioned-3';
		insertVersion(v3, charId, 'Three', 'Version three', []);
		const rev = (serverDb.getChat(chatId) as any).groupRev ?? 0;
		serverDb.updateChatGroup(chatId, rev, 'rotate', [
			{ characterId: charId, characterVersionId: v3, muted: false },
			{ characterId: otherId, characterVersionId: otherV, muted: false }
		]);
		const released = await call('manage_character_versions', {
			characterId: charId,
			action: 'delete',
			versionId: v1
		});
		expect(released.msg.ok).toBe(true);
	});
});
