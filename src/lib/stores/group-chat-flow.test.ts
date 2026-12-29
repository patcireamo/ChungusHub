/**
 * Group chat creation and add-character plumbing through the stores, plus the library
 * counters that must see group memberships. Run with `bun test`.
 *
 * Runes are compile-time macros, so `$state`/`$derived` are shimmed before the modules load,
 * the same shape chat-setup-birth.test.ts uses. The database is an in-memory store so a
 * failed call can be told apart from a partial write, and every module stub is restored in
 * afterAll for the next test file in the process.
 */
import { describe, test, expect, beforeEach, afterAll, mock } from 'bun:test';

const identity = <T>(value?: T): T | undefined => value;
(globalThis as unknown as { $state: unknown }).$state = Object.assign(identity, {
	raw: identity,
	snapshot: <T>(value: T): T => (value === undefined ? value : (structuredClone(value) as T))
});
(globalThis as unknown as { $derived: unknown }).$derived = Object.assign(identity, {
	by: <T>(fn: () => T): T => fn()
});

interface MockChat {
	id: string;
	title?: string;
	characterId?: string | null;
	characterVersionId?: string | null;
	groupMode?: 'rotate' | 'manual' | null;
	groupRev?: number;
	groupMembers?: {
		characterId: string;
		characterVersionId: string | null;
		position: number;
		muted: boolean;
		label: string;
	}[];
	[key: string]: unknown;
}

const server = {
	chats: new Map<string, MockChat>(),
	messages: [] as Record<string, unknown>[],
	entries: [] as Record<string, unknown>[],
	versions: [] as Record<string, unknown>[],
	settings: new Map<string, string>(),
	greetings: new Map<string, string[]>(),
	groupUpdateError: null as Error | null,
	calls: {
		insertChat: [] as Record<string, unknown>[],
		insertGroupChat: [] as { chat: Record<string, unknown>; characterIds: string[] }[],
		updateChatGroup: [] as {
			chatId: string;
			expectedRev: number;
			mode: string;
			members: { characterId: string; characterVersionId?: string | null; muted: boolean }[];
		}[],
		updateChat: [] as Record<string, unknown>[],
		insertMessage: [] as Record<string, unknown>[],
		setChatSeededGreetings: [] as { chatId: string; greetings: string[] }[]
	}
};

const copy = <T>(value: T): T => structuredClone(value);

const realDatabase = { ...(await import('$lib/services/database')) };
const realTransport = { ...(await import('$lib/services/transport')) };
const realMemory = { ...(await import('$lib/memory/store.svelte')) };

afterAll(() => {
	mock.module('$lib/services/database', () => realDatabase);
	mock.module('$lib/services/transport', () => realTransport);
	mock.module('$lib/memory/store.svelte', () => realMemory);
});

mock.module('$lib/services/database', () => ({
	...realDatabase,
	db: {
		getSetting: async (key: string) => server.settings.get(key) ?? null,
		setSetting: async (key: string, value: string) => {
			server.settings.set(key, value);
		},

		getAllChats: async () => [...server.chats.values()].map(copy),
		getChat: async (id: string) => (server.chats.has(id) ? copy(server.chats.get(id)!) : null),
		insertChat: async (chat: Record<string, unknown>) => {
			server.calls.insertChat.push(copy(chat));
			server.chats.set(chat.id as string, copy(chat) as MockChat);
		},
		insertGroupChat: async (chat: Record<string, unknown>, characterIds: string[]) => {
			server.calls.insertGroupChat.push({ chat: copy(chat), characterIds: [...characterIds] });
			const row: MockChat = copy(chat) as MockChat;
			row.groupMode = (chat.groupMode as 'rotate' | 'manual' | null) ?? 'rotate';
			row.groupRev = 0;
			row.groupMembers = characterIds.map((characterId, position) => ({
				characterId,
				characterVersionId: null,
				position,
				muted: false,
				label: `Member ${position + 1}`
			}));
			server.chats.set(chat.id as string, row);
		},
		updateChatGroup: async (
			chatId: string,
			expectedRev: number,
			mode: 'rotate' | 'manual',
			members: { characterId: string; characterVersionId?: string | null; muted: boolean }[]
		) => {
			server.calls.updateChatGroup.push({
				chatId,
				expectedRev,
				mode,
				members: copy(members)
			});
			if (server.groupUpdateError) throw server.groupUpdateError;
			const row = server.chats.get(chatId);
			if (!row) throw new Error(`updateChatGroup: no chat ${chatId}`);
			if ((row.groupRev ?? 0) !== expectedRev) throw new Error('updateChatGroup: conflict');
			row.groupMode = mode;
			row.groupRev = expectedRev + 1;
			const existing = new Map((row.groupMembers ?? []).map((m) => [m.characterId, m]));
			const used = new Set<string>();
			row.groupMembers = members.map((member, position) => {
				const prior = existing.get(member.characterId);
				let label = prior?.label;
				if (!label) {
					const base =
						(server.entries.find((e) => e.id === member.characterId)?.identity as
							| { name?: string }
							| undefined)?.name?.trim() || 'Unnamed Character';
					label = base;
					let suffix = 2;
					while (used.has(label)) label = `${base} (${suffix++})`;
				}
				used.add(label);
				return {
					characterId: member.characterId,
					characterVersionId: member.characterVersionId ?? prior?.characterVersionId ?? null,
					position,
					muted: member.muted,
					label
				};
			});
		},
		importChat: async (chat: Record<string, unknown>, messages: Record<string, unknown>[]) => {
			server.chats.set(chat.id as string, copy(chat) as MockChat);
			for (const message of messages) server.messages.push(copy(message));
		},
		updateChat: async (patch: Record<string, unknown>) => {
			server.calls.updateChat.push(copy(patch));
			const row = server.chats.get(patch.id as string);
			if (!row) throw new Error(`updateChat: no chat ${patch.id}`);
			Object.assign(row, copy(patch));
		},
		deleteChat: async (id: string) => {
			server.chats.delete(id);
		},
		setChatSeededGreetings: async (chatId: string, greetings: string[]) => {
			server.calls.setChatSeededGreetings.push({ chatId, greetings: [...greetings] });
			server.greetings.set(chatId, [...greetings]);
		},
		insertMessage: async (message: Record<string, unknown>) => {
			server.calls.insertMessage.push(copy(message));
			server.messages.push(copy(message));
		},
		appendGroupMessage: async (message: Record<string, unknown>) => {
			server.messages.push(copy(message));
			const row = server.chats.get(message.chatId as string);
			if (row) {
				row.rootMessageId ??= message.parentId === null ? message.id : null;
				row.activeLeafId = message.id;
			}
		},
		getMessagesDelta: async (chatId: string) =>
			server.chats.has(chatId)
				? {
						rev: 1,
						chat: copy(server.chats.get(chatId)!),
						full: true,
						messages: server.messages.filter((m) => m.chatId === chatId).map(copy)
					}
				: null,
		getLastPersonaByChat: async () => ({}),
		getMessageCounts: async () => ({}),
		getLastUserMessageTimes: async () => ({}),

		getAllLibraryEntries: async () => server.entries.map(copy),
		insertLibraryEntry: async (entry: Record<string, unknown>) => {
			server.entries.push(copy(entry));
		},
		updateLibraryEntry: async (entry: Record<string, unknown>) => {
			const at = server.entries.findIndex((e) => e.id === entry.id);
			if (at < 0) throw new Error(`updateLibraryEntry: no entry ${entry.id}`);
			server.entries[at] = copy(entry);
			return [];
		},
		deleteLibraryEntry: async (id: string) => {
			server.entries = server.entries.filter((e) => e.id !== id);
			server.versions = server.versions.filter((v) => v.entryId !== id);
			return null;
		},

		getAllCharacterVersions: async () => server.versions.map(copy),
		insertCharacterVersion: async (version: Record<string, unknown>) => {
			server.versions.push(copy(version));
		},
		deleteCharacterVersion: async (id: string) => {
			server.versions = server.versions.filter((v) => v.id !== id);
		},
		renameCharacterVersion: async (id: string, name: string) => {
			const row = server.versions.find((v) => v.id === id);
			if (row) row.name = name;
		},
		pinUnpinnedChatsToVersion: async (entryId: string, versionId: string) => {
			for (const chat of server.chats.values()) {
				if (chat.characterId === entryId && !chat.characterVersionId) chat.characterVersionId = versionId;
				for (const member of chat.groupMembers ?? []) {
					if (member.characterId === entryId && !member.characterVersionId) {
						member.characterVersionId = versionId;
					}
				}
			}
		},

		deleteConnectionCredentials: async () => {}
	}
}));

mock.module('$lib/services/transport', () => ({
	...realTransport,
	llmStatus: async () => [],
	stopGeneration: () => {},
	getClientId: () => 'test-client',
	apiGet: async () => ({ presets: [], drafts: [] }),
	apiSend: async () => ({})
}));

mock.module('$lib/memory/store.svelte', () => ({
	...realMemory,
	memoryStore: {
		activeChatId: null,
		loadForChat: async () => {},
		syncForPath: async () => {},
		clear: () => {}
	}
}));

const { chatStore } = await import('./chat.svelte');
const { characterLibraryStore, chatCharacterIds, chatHasCharacter } = await import(
	'./characterLibrary.svelte'
);
const { uiStore } = await import('./ui.svelte');
const { chatCastStore } = await import('./chatCast.svelte');
const { normalizeChatFeatureState } = await import('$lib/types/chat');

let clock = 1_700_000_000_000;

function libraryRow(type: 'character' | 'persona', name: string, extra: Record<string, unknown> = {}) {
	clock += 1000;
	return {
		id: crypto.randomUUID(),
		type,
		identity: { name, tags: [] },
		data: { traits: { personality: '', description: `${name} description`, background: '' } },
		isFavorite: false,
		createdAt: clock,
		updatedAt: clock,
		...extra
	};
}

function addCharacter(name: string, extra: Record<string, unknown> = {}): string {
	const entry = libraryRow('character', name, extra);
	server.entries.push(entry);
	return entry.id as string;
}

function groupChatRow(id: string, members: MockChat['groupMembers'], overrides: Partial<MockChat> = {}) {
	server.chats.set(id, {
		id,
		title: id,
		characterId: null,
		characterVersionId: null,
		groupMode: 'rotate',
		groupRev: 1,
		groupMembers: members,
		...overrides
	});
}

const member = (
	characterId: string,
	characterVersionId: string | null = null,
	position = 0,
	muted = false
) => ({
	characterId,
	characterVersionId,
	position,
	muted,
	label: characterId
});

beforeEach(async () => {
	server.chats.clear();
	server.messages.length = 0;
	server.entries = [];
	server.versions = [];
	server.greetings.clear();
	server.settings.clear();
	server.groupUpdateError = null;
	server.calls.insertChat.length = 0;
	server.calls.insertGroupChat.length = 0;
	server.calls.updateChatGroup.length = 0;
	server.calls.updateChat.length = 0;
	server.calls.insertMessage.length = 0;
	server.calls.setChatSeededGreetings.length = 0;

	chatStore.chats = [];
	chatStore.activeChatId = null;
	chatStore.currentChatState = null;
	chatStore.stream = null;
	chatStore.liveElsewhere = null;
	uiStore.libraryOpen = false;
	uiStore.libraryTab = 'characters';
	uiStore.libraryEditorId = null;
	uiStore.clearNewChat();
	await characterLibraryStore.refresh();
});

describe('createGroupChat', () => {
	test('creates an empty group on the chosen persona and app defaults, then opens it', async () => {
		const lila = addCharacter('Lila', {
			defaultPersonaId: 'card-persona',
			defaultConnectionId: 'card-connection',
			defaultPresetId: 'card-preset'
		});
		const elara = addCharacter('Elara');
		await characterLibraryStore.refresh();
		uiStore.startGroupChat([lila, elara]);
		uiStore.advanceNewChatGroup();

		const chatId = await chatStore.createGroupChat({
			characterIds: [lila, elara],
			personaId: 'picked-persona'
		});

		expect(server.calls.insertGroupChat).toHaveLength(1);
		const sent = server.calls.insertGroupChat[0];
		expect(sent.characterIds).toEqual([lila, elara]);
		expect(sent.chat.id).toBe(chatId);
		expect(sent.chat.title).toMatch(/^Lila, Elara - \d{4}-\d{2}-\d{2}$/);
		expect(sent.chat.groupMode).toBe('rotate');
		expect(sent.chat.characterId).toBeNull();
		expect(sent.chat.characterVersionId).toBeNull();
		expect(sent.chat.rootMessageId).toBeNull();
		expect(sent.chat.activeLeafId).toBeNull();
		const claims = normalizeChatFeatureState(sent.chat.featureState);
		expect(claims.persona).toBe('picked-persona');
		expect(claims.connection).toBeNull();
		expect(claims.preset).toBeNull();

		// No card greeting chain and no message writes on creation.
		expect(server.calls.insertMessage).toHaveLength(0);
		expect(server.calls.setChatSeededGreetings).toHaveLength(0);
		expect(server.calls.insertChat).toHaveLength(0);

		expect(chatStore.activeChatId).toBe(chatId);
		expect(chatStore.currentChatState?.chat.id).toBe(chatId);
		expect(chatStore.currentChatState?.allMessages).toEqual([]);
		expect(uiStore.newChatStep).toBeNull();
	});

	test('suggests the short title with +N once the cast passes two', async () => {
		const ids = ['Lila', 'Elara', 'Ivy', 'Nyx'].map((name) => addCharacter(name));
		await characterLibraryStore.refresh();

		const chatId = await chatStore.createGroupChat({ characterIds: ids, personaId: 'p1' });

		const stored = server.chats.get(chatId)!;
		expect(stored.title).toMatch(/^Lila, Elara \+2 - \d{4}-\d{2}-\d{2}$/);
	});

	test('refuses fewer than two distinct characters before writing anything', async () => {
		const lila = addCharacter('Lila');
		await characterLibraryStore.refresh();

		await expect(
			chatStore.createGroupChat({ characterIds: [lila, lila], personaId: 'p1' })
		).rejects.toThrow();
		expect(server.calls.insertGroupChat).toHaveLength(0);
		expect(chatStore.chats).toHaveLength(0);
	});
});

describe('updateGroup', () => {
	test('sends the revision-guarded edit and adopts the returned cast', async () => {
		const lila = addCharacter('Lila');
		const elara = addCharacter('Elara');
		await characterLibraryStore.refresh();
		groupChatRow('g1', [member(lila, 'v1', 0), member(elara, null, 1)], { groupRev: 2 });
		chatStore.chats = [copy(server.chats.get('g1')!) as never];

		await chatStore.updateGroup('g1', 2, 'manual', [
			{ characterId: elara, muted: true },
			{ characterId: lila, characterVersionId: 'v1', muted: false }
		]);

		expect(server.calls.updateChatGroup).toEqual([
			{
				chatId: 'g1',
				expectedRev: 2,
				mode: 'manual',
				members: [
					{ characterId: elara, muted: true },
					{ characterId: lila, characterVersionId: 'v1', muted: false }
				]
			}
		]);
		const row = chatStore.chats.find((c) => c.id === 'g1')!;
		expect(row.groupMode).toBe('manual');
		expect(row.groupRev).toBe(3);
		expect(row.groupMembers?.map((m) => m.characterId)).toEqual([elara, lila]);
		expect(row.groupMembers?.map((m) => m.muted)).toEqual([true, false]);
	});

	test('reloads the chat on a conflict and still reports the failure', async () => {
		const lila = addCharacter('Lila');
		await characterLibraryStore.refresh();
		groupChatRow('g1', [member(lila, null, 0)], { groupRev: 2 });
		chatStore.chats = [copy(server.chats.get('g1')!) as never];
		// Another device moved the group on; the server refuses our stale revision and
		// answering the reload already hands us the newer row.
		server.chats.get('g1')!.groupRev = 7;
		server.chats.get('g1')!.groupMode = 'manual';
		server.chats.get('g1')!.groupMembers = [member(lila, null, 0, true)];
		server.groupUpdateError = new Error('group revision conflict');

		await expect(
			chatStore.updateGroup('g1', 2, 'manual', [{ characterId: lila, muted: false }])
		).rejects.toThrow('group revision conflict');

		const row = chatStore.chats.find((c) => c.id === 'g1')!;
		expect(row.groupRev).toBe(7);
		expect(row.groupMode).toBe('manual');
		expect(row.groupMembers?.[0].muted).toBe(true);
	});

	test('a reloaded row whose leaf moved re-reads the transcript instead of splitting chat and path', async () => {
		const lila = addCharacter('Lila');
		await characterLibraryStore.refresh();
		groupChatRow('g1', [member(lila, null, 0)], { groupRev: 2, activeLeafId: 'm2' });
		const row = (id: string, parentId: string | null, content: string) => ({
			id,
			chatId: 'g1',
			parentId,
			role: 'user',
			content,
			siblingIndex: 0
		});
		server.messages.push(
			row('m1', null, 'root'),
			row('m2', 'm1', 'old leaf'),
			row('m3', 'm1', 'new leaf')
		);
		chatStore.chats = [copy(server.chats.get('g1')!) as never];
		chatStore.activeChatId = 'g1';
		chatStore.currentChatState = {
			chat: copy(server.chats.get('g1')!) as never,
			activePath: server.messages.filter((m) => m.id === 'm1' || m.id === 'm2').map(copy) as never,
			allMessages: server.messages.map(copy) as never,
			messagesRev: 1
		};
		const viewRev = chatStore.viewRevision;
		// Another device swiped the open chat to m3 while our update was in flight.
		server.chats.get('g1')!.activeLeafId = 'm3';
		server.chats.get('g1')!.groupRev = 6;
		server.groupUpdateError = new Error('group revision conflict');

		await expect(
			chatStore.updateGroup('g1', 2, 'manual', [{ characterId: lila, muted: false }])
		).rejects.toThrow('group revision conflict');

		const state = chatStore.currentChatState!;
		expect(state.chat.activeLeafId).toBe('m3');
		expect(state.activePath.map((m) => m.id)).toEqual(['m1', 'm3']);
		expect(state.chat.groupRev).toBe(6);
		expect(chatStore.viewRevision).toBeGreaterThan(viewRev);
	});

	test('also refreshes the open chat state on success and conflict', async () => {
		const lila = addCharacter('Lila');
		await characterLibraryStore.refresh();
		groupChatRow('g1', [member(lila, null, 0)], { groupRev: 1 });
		chatStore.chats = [copy(server.chats.get('g1')!) as never];
		chatStore.activeChatId = 'g1';
		chatStore.currentChatState = {
			chat: copy(server.chats.get('g1')!) as never,
			activePath: [],
			allMessages: [],
			messagesRev: 1
		};

		await chatStore.updateGroup('g1', 1, 'manual', [{ characterId: lila, muted: true }]);

		expect(chatStore.currentChatState?.chat.groupMode).toBe('manual');
		expect(chatStore.currentChatState?.chat.groupMembers?.[0].muted).toBe(true);
	});
});

describe('library counters and usage with group memberships', () => {
	test('chatCharacterIds and chatHasCharacter include every group member once', () => {
		const group = {
			characterId: null,
			groupMembers: [member('a'), member('b'), member('a')]
		};
		expect(chatCharacterIds(group)).toEqual(['a', 'b']);
		expect(chatHasCharacter(group, 'b')).toBe(true);
		expect(chatHasCharacter(group, 'c')).toBe(false);
		expect(chatHasCharacter({ characterId: 'x', groupMembers: [] }, 'x')).toBe(true);
	});

	test('versionUsage counts single chats and group member bindings', async () => {
		server.chats.set('single', {
			id: 'single',
			characterId: 'char-1',
			characterVersionId: 'v1'
		});
		groupChatRow('group-1', [
			member('char-1', 'v1', 0),
			member('char-2', 'v2', 1)
		]);
		groupChatRow('group-2', [member('char-1', 'v2', 0)]);
		await characterLibraryStore.refresh();

		expect(await characterLibraryStore.versionUsage('char-1')).toEqual({ v1: 2, v2: 1 });
		expect(await characterLibraryStore.versionUsage('char-2')).toEqual({ v2: 1 });
	});

	test('getEntryUsage finds an entry bound directly and as a group member', async () => {
		server.chats.set('single', {
			id: 'single',
			characterId: 'char-1',
			characterVersionId: 'v1'
		});
		groupChatRow('group-1', [member('char-1', 'v1', 0), member('char-2', null, 1)]);
		groupChatRow('group-2', [member('char-2', null, 0)]);
		await characterLibraryStore.refresh();

		expect(await characterLibraryStore.getEntryUsage('char-1')).toEqual({
			chatCount: 2,
			castCount: 2,
			chatIds: ['single', 'group-1']
		});
		expect(await characterLibraryStore.getEntryUsage('char-2')).toEqual({
			chatCount: 2,
			castCount: 2,
			chatIds: ['group-1', 'group-2']
		});
		expect(await characterLibraryStore.getEntryUsage('unused')).toEqual({
			chatCount: 0,
			castCount: 0,
			chatIds: []
		});
	});

	test('getEntriesUsage counts distinct chats for a bulk selection including group co-members', async () => {
		server.chats.set('single', { id: 'single', characterId: 'char-1' });
		groupChatRow('group-1', [member('char-1'), member('char-2')]);
		await characterLibraryStore.refresh();

		expect(await characterLibraryStore.getEntriesUsage(['char-1', 'char-2'])).toEqual({
			boundCount: 2,
			chatCount: 2
		});
	});

	test('deleteEntries returns single and group chats whose cast changed', async () => {
		const one = libraryRow('character', 'One');
		const two = libraryRow('character', 'Two');
		server.entries.push(one, two);
		server.chats.set('single', { id: 'single', characterId: one.id });
		groupChatRow('group-1', [member(one.id as string), member(two.id as string)]);
		await characterLibraryStore.refresh();

		const affected = await characterLibraryStore.deleteEntries([one.id as string]);

		expect(affected.sort()).toEqual(['group-1', 'single']);
		// Only the single chat needed the pointer cleared; the group is detached server-side.
		expect(server.calls.updateChat).toHaveLength(1);
		expect(server.calls.updateChat[0].id).toBe('single');
	});

	test('unbindCharacterFromChats drops the deleted member and advances the local group revision', () => {
		const first = member('char-1', 'v1', 0);
		const second = member('char-2', 'v2', 1);
		chatStore.chats = [
			{
				id: 'group-1',
				title: 'Group',
				createdAt: clock,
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
				groupRev: 4,
				groupMembers: [first, second]
			}
		];

		chatStore.unbindCharacterFromChats(['group-1'], ['char-1']);

		expect(chatStore.chats[0].groupMembers?.map((m) => m.characterId)).toEqual(['char-2']);
		expect(chatStore.chats[0].groupRev).toBe(5);
	});
});

describe('chatCastStore with groups', () => {
	test('load keeps ordered member slots and names a gone card by its saved label', async () => {
		const lila = addCharacter('Lila');
		const elara = addCharacter('Elara');
		const gone = crypto.randomUUID();
		groupChatRow('cast-group', [
			{ ...member(elara), position: 1, label: 'Elara (Lead)' },
			{ ...member(gone), position: 2, label: 'Gone (old)' },
			{ ...member(lila), position: 0, label: 'Lila' }
		]);
		await characterLibraryStore.refresh();
		await chatCastStore.load();

		const cast = chatCastStore.charactersForChat('cast-group');
		expect(cast.map((member) => member.libraryEntryId)).toEqual([lila, elara, gone]);
		expect(cast.map((member) => member.name)).toEqual(['Lila', 'Elara (Lead)', 'Gone (old)']);
		expect(cast[2].imageUrl).toBeNull();
		chatCastStore.removeChat('cast-group');
	});

	test('cast updates keep order, dedupe ids and drop removed members', () => {
		chatCastStore.setCastForChat('cast-edit', [
			{ characterId: 'b', label: 'Beta' },
			{ characterId: 'a', label: 'Alpha' },
			{ characterId: 'b', label: 'Beta again' }
		]);
		expect(chatCastStore.charactersForChat('cast-edit').map((m) => m.libraryEntryId)).toEqual([
			'b',
			'a'
		]);

		chatCastStore.removeCharactersFromChat('cast-edit', ['b']);
		expect(chatCastStore.charactersForChat('cast-edit').map((m) => m.libraryEntryId)).toEqual([
			'a'
		]);
		chatCastStore.removeChat('cast-edit');
	});

	test('chatsByCharacter lists a group once per member, and latestChatForCharacter skips groups', () => {
		chatCastStore.setCastForChat('shared-group', [
			{ characterId: 'a', label: 'A' },
			{ characterId: 'b', label: 'B' }
		]);
		chatCastStore.setCastForChat('solo-a', ['a']);
		chatCastStore.setCastForChat('solo-b', ['b']);

		expect(chatCastStore.chatsByCharacter().get('a')?.sort()).toEqual(['shared-group', 'solo-a']);
		expect(chatCastStore.chatsByCharacter().get('b')?.sort()).toEqual(['shared-group', 'solo-b']);
		const chats = [
			{ id: 'shared-group', updatedAt: 300, groupMode: 'rotate' as const },
			{ id: 'solo-a', updatedAt: 200, groupMode: null },
			{ id: 'old-solo-a', updatedAt: 100, groupMode: null }
		];
		chatCastStore.setCastForChat('old-solo-a', ['a']);
		expect(chatCastStore.latestChatForCharacter('a', chats)).toBe('solo-a');
		expect(chatCastStore.latestChatForCharacter('missing', chats)).toBeNull();

		chatCastStore.removeChat('shared-group');
		chatCastStore.removeChat('solo-a');
		chatCastStore.removeChat('solo-b');
		chatCastStore.removeChat('old-solo-a');
	});
});
