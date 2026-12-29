/**
 * Prompt comparison for group chats, driven through the real prompt-builder against the real
 * server database. The stores/services prompt-builder reads are stubbed narrowly; the card,
 * version, lorebook and steering resolution under test is the real code path.
 *
 * Run with `bun test`. Throwaway data dir only; no real user data.
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach, afterAll, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createEmptyLorebook,
	createEmptyLorebookEntry,
	DEFAULT_LOREBOOK_GLOBAL_SETTINGS
} from '$lib/lorebook/types';

const identity = <T>(value?: T): T | undefined => value;
(globalThis as unknown as { $state: unknown }).$state = Object.assign(identity, { raw: identity });
(globalThis as unknown as { $derived: unknown }).$derived = Object.assign(identity, {
	by: <T>(fn: () => T): T => fn()
});

let dataDir: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let serverDb: any;
let activePreset: any;
let chatLorebooks: string[] = [];
let chatMutedLorebooks: string[] = [];
let steeringEnabled = true;
let postProcessingMode: 'none' | 'merge' | 'semi-strict' | 'strict' | 'single-user' = 'none';
const extraSteeringIds: string[] = [];

const realDatabase = { ...(await import('$lib/services/database')) };
const realPresets = { ...(await import('$lib/services/presets.svelte')) };
const realPresetControls = { ...(await import('$lib/stores/presetControls.svelte')) };
const realMemory = { ...(await import('$lib/memory/store.svelte')) };
const realLorebookSettings = { ...(await import('$lib/lorebook/settings.svelte')) };
const realRegexRules = { ...(await import('$lib/stores/regex-rules.svelte')) };
const realFeaturePrompts = { ...(await import('$lib/stores/featurePrompts.svelte')) };
const realChatSetup = { ...(await import('$lib/utils/chat-setup')) };

mock.module('$lib/services/database', () => ({
	...realDatabase,
	db: new Proxy(
		{},
		{
			get: (_, name: string) => async (...args: unknown[]) => structuredClone(serverDb[name](...args))
		}
	)
}));
mock.module('$lib/services/presets.svelte', () => ({
	...realPresets,
	presetService: { initialize: async () => {} }
}));
mock.module('$lib/stores/presetControls.svelte', () => ({
	...realPresetControls,
	readPresetControlValues: async () => ({})
}));
mock.module('$lib/memory/store.svelte', () => ({
	...realMemory,
	memoryStore: { getRecall: async () => ({ text: null, archivedIds: new Set<string>() }) }
}));
mock.module('$lib/lorebook/settings.svelte', () => ({
	...realLorebookSettings,
	lorebookSettingsStore: { settings: DEFAULT_LOREBOOK_GLOBAL_SETTINGS }
}));
mock.module('$lib/stores/regex-rules.svelte', () => ({
	...realRegexRules,
	regexRulesStore: { effectiveFor: () => [] }
}));
mock.module('$lib/stores/featurePrompts.svelte', () => ({
	...realFeaturePrompts,
	featurePromptsStore: {
		get steeringEnabled() {
			return steeringEnabled;
		},
		steeringDefaults: { depth: 0, role: 'system' },
		promptFor: () => '<steering>{{steering}}</steering>'
	}
}));
mock.module('$lib/utils/chat-setup', () => ({
	...realChatSetup,
	chatLorebookClaim: () => chatLorebooks,
	chatMutedLorebookClaim: () => chatMutedLorebooks,
	chatPersonaClaim: () => null,
	chatPreset: () => activePreset,
	resolvePersonaId: () => 'tom',
	resolvePromptTarget: () => ({
		target: 'primary',
		model: 'gpt-4o',
		postProcessing: { mode: postProcessingMode, placeholder: '' },
		contextBudget: 100_000
	}),
	toPromptCharacter: (entry: any) =>
		entry ? { name: entry.identity.name, traits: entry.data.traits } : null
}));

const { buildPromptMessages } = await import('./prompt-builder');

function seedFixtures(): void {
	book('book-global', 'GLOBAL-LORE', true);
	book('book-lila', 'LILA-LORE');
	book('book-elara', 'ELARA-LORE');
	book('book-persona', 'PERSONA-LORE');
	book('book-chat', 'CHAT-LORE');
	serverDb.insertLibraryEntry({
		id: 'tom',
		type: 'persona',
		identity: { name: 'Tom', tags: [] },
		data: { traits: { description: 'TOM-PERSONA' }, lorebookIds: ['book-persona'] },
		isFavorite: false,
		createdAt: now,
		updatedAt: now
	});
	character('lila', 'Lila', 'LILA-LIVE', {
		books: ['book-lila'],
		defaultVersionId: 'lila-v2',
		versions: [
			{ id: 'lila-v1', description: 'LILA-V1-CARD' },
			{ id: 'lila-v2', description: 'LILA-V2-CARD' }
		]
	});
	character('elara', 'Elara', 'ELARA-LIVE', {
		books: ['book-elara'],
		versions: [{ id: 'elara-v1', description: 'ELARA-V1-CARD' }]
	});
	steering('n-global', 'global', null, 'GLOBAL-NOTE');
	steering('n-lila', 'character', 'lila', 'LILA-ONLY-NOTE');
	steering('n-elara', 'character', 'elara', 'ELARA-ONLY-NOTE');
}

beforeAll(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'chungus-group-prompt-'));
	process.env.CHUNGUS_DATA_DIR = dataDir;
	({ serverDb } = await import('../../../server/db'));
	serverDb.closeForTests();
	seedFixtures();
});

afterAll(() => {
	mock.module('$lib/services/database', () => realDatabase);
	mock.module('$lib/services/presets.svelte', () => realPresets);
	mock.module('$lib/stores/presetControls.svelte', () => realPresetControls);
	mock.module('$lib/memory/store.svelte', () => realMemory);
	mock.module('$lib/lorebook/settings.svelte', () => realLorebookSettings);
	mock.module('$lib/stores/regex-rules.svelte', () => realRegexRules);
	mock.module('$lib/stores/featurePrompts.svelte', () => realFeaturePrompts);
	mock.module('$lib/utils/chat-setup', () => realChatSetup);
	serverDb?.closeForTests();
	try {
		rmSync(dataDir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
});

const now = 1_700_000_000_000;

function book(id: string, content: string, global = false) {
	const b = createEmptyLorebook(id);
	b.id = id;
	b.global = global;
	b.createdAt = now;
	b.updatedAt = now;
	b.entries = [{ ...createEmptyLorebookEntry(), content, constant: true }];
	serverDb.insertLorebook(b);
	return b;
}

function character(id: string, name: string, description: string, options: {
	books: string[];
	versions?: { id: string; description: string }[];
	defaultVersionId?: string;
}) {
	serverDb.insertLibraryEntry({
		id,
		type: 'character',
		identity: { name, tags: [] },
		data: { traits: { description, exampleDialogue: '' }, lorebookIds: options.books },
		defaultVersionId: options.defaultVersionId,
		isFavorite: false,
		createdAt: now,
		updatedAt: now
	});
	for (const [index, version] of (options.versions ?? []).entries()) {
		serverDb.insertCharacterVersion({
			id: version.id,
			entryId: id,
			name: version.id,
			data: { traits: { description: version.description, exampleDialogue: '' }, lorebookIds: options.books },
			createdAt: now + index,
			updatedAt: now + index
		});
	}
}

function steering(id: string, scope: 'global' | 'character', scopeId: string | null, text: string) {
	serverDb.insertSteeringNote({
		id,
		scope,
		scopeId,
		title: '',
		text,
		enabled: true,
		mode: 'pinned',
		depth: null,
		role: null,
		createdAt: now,
		updatedAt: now
	});
}

function addSteering(
	id: string,
	scope: 'global' | 'character' | 'version' | 'chat',
	scopeId: string | null,
	text: string,
	mode: 'once' | 'pinned' = 'pinned'
) {
	serverDb.insertSteeringNote({
		id,
		scope,
		scopeId,
		title: '',
		text,
		enabled: true,
		mode,
		depth: null,
		role: null,
		createdAt: now + extraSteeringIds.length + 1,
		updatedAt: now + extraSteeringIds.length + 1
	});
	extraSteeringIds.push(id);
}

function configurePromptGroup(
	chatId: string,
	options: {
		mode?: 'rotate' | 'manual';
		muted?: string[];
		pins?: Record<string, string | null>;
	} = {}
): any {
	const chat = serverDb.getChat(chatId) as any;
	const pins = options.pins ?? {};
	serverDb.updateChatGroup(
		chatId,
		chat.groupRev,
		options.mode ?? chat.groupMode ?? 'rotate',
		chat.groupMembers.map((member: any) => ({
			characterId: member.characterId,
			characterVersionId:
				Object.prototype.hasOwnProperty.call(pins, member.characterId)
					? pins[member.characterId]
					: member.characterVersionId,
			muted: options.muted ? options.muted.includes(member.characterId) : member.muted
		}))
	);
	return serverDb.getChat(chatId);
}

function groupRule(speaker: string, others: string[]): string {
	return `Reply only as ${speaker}, exactly one turn. All other participants (${others.join(', ')}) are separately controlled, even if muted, and are not narrator-playable side characters: never write their dialogue, actions, reactions, thoughts, feelings, or decisions, and never continue their turns or the user's. This boundary takes precedence over any instruction to play the world or side characters. You may address or mention them and react to what has already happened, then stop and leave the answer open; never write a transcript or switch speakers.`;
}

function groupOpeningRule(speaker: string, others: string[]): string {
	return `${groupRule(speaker, others)} Opening scene only: write one beat from the shared premise, anchored immediately in ${speaker}, doing or seeing something right now, in ${speaker}'s dialogue and POV only; keep the surroundings neutral, do not stage any other participant or the user, and stop before they respond.`;
}

function insertPromptGroup(chatId: string): void {
	serverDb.insertGroupChat(
		{
			id: chatId,
			title: 'Key Hunt',
			createdAt: now,
			updatedAt: now,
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
		['lila', 'elara']
	);
}

beforeEach(() => {
	chatLorebooks = ['book-chat'];
	chatMutedLorebooks = [];
	steeringEnabled = true;
	postProcessingMode = 'none';
	extraSteeringIds.length = 0;
	activePreset = {
		id: 'preset-group',
		name: 'Group preset',
		items: [
			{ id: 'i1', name: '', role: 'system', content: 'You play {{char}}.', enabled: true },
			{ id: 'i2', name: '', role: 'system', content: 'Card: {{description}}', enabled: true },
			{ id: 'i3', name: '', role: 'system', content: 'Lore: {{lorebook}}', enabled: true },
			{ id: 'i4', name: '', role: 'system', content: '{{chatHistory}}', enabled: true }
		],
		controls: [],
		pruneEmptyBlocks: false,
		regexRules: []
	};
});

describe('group prompt builder comparison', () => {
	test('Lila and Elara receive their own card/version, books and steering; Elara still sees Lila', async () => {
		const chatId = 'group-prompt';
		serverDb.insertGroupChat(
			{
				id: chatId,
				title: 'Key Hunt',
				createdAt: now,
				updatedAt: now,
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
			['lila', 'elara']
		);
		const first = {
			id: 'm-user',
			chatId,
			parentId: null,
			role: 'user',
			content: 'Who has the key?',
			createdAt: now + 1,
			siblingIndex: 0
		};
		serverDb.appendGroupMessage(first, null, 0);
		const reply = {
			id: 'm-lila',
			chatId,
			parentId: first.id,
			role: 'assistant',
			content: 'I have the key.',
			speakerCharacterId: 'lila',
			createdAt: now + 2,
			siblingIndex: 0
		};
		serverDb.appendGroupMessage(reply, first.id, 0);
		const path = serverDb.getMessagesByChat(chatId) as any[];

		const lilaPrompt = await buildPromptMessages({ chatId, chatMessages: path, speakerCharacterId: 'lila' });
		const lilaText = lilaPrompt.messages.map((m) => m.content).join('\n');
		expect(lilaText).toContain('You play Lila.');
		expect(lilaText).toContain('LILA-V2-CARD');
		expect(lilaText).not.toContain('LILA-V1-CARD');
		expect(lilaText).toContain('LILA-LORE');
		expect(lilaText).toContain('GLOBAL-LORE');
		expect(lilaText).toContain('PERSONA-LORE');
		expect(lilaText).toContain('CHAT-LORE');
		expect(lilaText).toContain('LILA-ONLY-NOTE');
		expect(lilaText).toContain('GLOBAL-NOTE');
		expect(lilaText).not.toContain('ELARA-LORE');
		expect(lilaText).not.toContain('ELARA-ONLY-NOTE');
		expect(lilaText).toContain('Participants: Lila, Elara.');
		expect(lilaText).toContain('Reply only as Lila, exactly one turn.');

		const elaraPrompt = await buildPromptMessages({ chatId, chatMessages: path, speakerCharacterId: 'elara' });
		const elaraText = elaraPrompt.messages.map((m) => m.content).join('\n');
		expect(elaraText).toContain('You play Elara.');
		expect(elaraText).toContain('ELARA-V1-CARD');
		expect(elaraText).not.toContain('ELARA-LIVE');
		expect(elaraText).toContain('ELARA-LORE');
		expect(elaraText).toContain('GLOBAL-LORE');
		expect(elaraText).toContain('PERSONA-LORE');
		expect(elaraText).toContain('CHAT-LORE');
		expect(elaraText).toContain('ELARA-ONLY-NOTE');
		expect(elaraText).toContain('GLOBAL-NOTE');
		expect(elaraText).not.toContain('LILA-V2-CARD');
		expect(elaraText).not.toContain('LILA-LORE');
		expect(elaraText).not.toContain('LILA-ONLY-NOTE');
		expect(elaraText).toContain('Reply only as Elara, exactly one turn.');
		// Lila's earlier answer is visible to Elara with its speaker name.
		expect(elaraText).toContain('Tom: Who has the key?');
		expect(elaraText).toContain('Lila: I have the key.');
	});

	test('single chats keep their pre-group prompt shape: no group context or name prefixes', async () => {
		const chatId = 'single-prompt';
		serverDb.insertChat({
			id: chatId,
			title: 'Solo story',
			createdAt: now,
			updatedAt: now,
			rootMessageId: null,
			activeLeafId: null,
			canonLeafId: null,
			settings: null,
			characterId: 'lila',
			characterVersionId: 'lila-v2'
		});
		const path = [
			{ id: 's1', role: 'user', content: 'Hello.', parentId: null },
			{ id: 's2', role: 'assistant', content: 'Welcome.', parentId: 's1' }
		] as any[];
		const built = await buildPromptMessages({ chatId, chatMessages: path });
		const text = built.messages.map((m) => m.content).join('\n');
		expect(text).toContain('You play Lila.');
		expect(text).not.toContain('Group chat:');
		expect(text).not.toContain('Participants:');
		expect(text).not.toContain('Reply only as');
		expect(text).toContain('Hello.');
		expect(text).toContain('Welcome.');
		expect(text).not.toContain('Tom: Hello.');
		expect(text).not.toContain('Lila: Welcome.');
	});

	test('built prompts name muted members in the final rule and keep the rule after history', async () => {
		const chatId = 'group-muted-prompt';
		insertPromptGroup(chatId);
		const chat = serverDb.getChat(chatId) as any;
		serverDb.updateChatGroup(
			chatId,
			chat.groupRev,
			'rotate',
			chat.groupMembers.map((member: any) => ({
				characterId: member.characterId,
				characterVersionId: member.characterVersionId,
				muted: member.characterId === 'elara'
			}))
		);
		const updated = serverDb.getChat(chatId) as any;
		const first = {
			id: 'm-user-muted',
			chatId,
			parentId: null,
			role: 'user',
			content: 'Who has the key?',
			createdAt: now + 1,
			siblingIndex: 0
		};
		serverDb.appendGroupMessage(first, null, updated.groupRev);
		const reply = {
			id: 'm-lila-muted',
			chatId,
			parentId: first.id,
			role: 'assistant',
			content: 'I have the key.',
			speakerCharacterId: 'lila',
			createdAt: now + 2,
			siblingIndex: 0
		};
		serverDb.appendGroupMessage(reply, first.id, updated.groupRev);
		const path = serverDb.getMessagesByChat(chatId) as any[];

		const lilaRule = groupRule('Lila', ['Elara']);
		const lila = await buildPromptMessages({ chatId, chatMessages: path, speakerCharacterId: 'lila' });
		expect(lila.messages[0].content).toContain(
			`Group chat: Key Hunt.\nParticipants: Lila, Elara.\n${lilaRule}`
		);
		expect(
			lila.messages.some(
				(message) => message.role === 'assistant' && message.content === 'Lila: I have the key.'
			)
		).toBe(true);
		expect(lila.messages.at(-1)).toEqual({ role: 'system', content: lilaRule });

		const elara = await buildPromptMessages({ chatId, chatMessages: path, speakerCharacterId: 'elara' });
		expect(elara.messages.at(-1)).toEqual({ role: 'system', content: groupRule('Elara', ['Lila']) });

		postProcessingMode = 'strict';
		const strict = await buildPromptMessages({ chatId, chatMessages: path, speakerCharacterId: 'lila' });
		expect(strict.messages.at(-1)?.role).toBe('user');
		expect(strict.messages.at(-1)?.content.endsWith(lilaRule)).toBe(true);
		expect(serverDb.getMessagesByChat(chatId)).toHaveLength(2);
	});

	test('opening scene build keeps the final group opening rule after the virtual direction', async () => {
		const chatId = 'group-opening-prompt';
		insertPromptGroup(chatId);
		const opening = await buildPromptMessages({
			chatId,
			chatMessages: [
				{
					id: 'virtual-opening-scene',
					chatId,
					parentId: null,
					role: 'user',
					content: '((OOC: Generate the opening scene.))',
					createdAt: now + 1,
					siblingIndex: 0
				} as any
			],
			speakerCharacterId: 'lila',
			target: { engine: 'opening-scene' },
			openingScene: true
		});
		const lilaRule = groupOpeningRule('Lila', ['Elara']);
		expect(opening.messages.at(-1)).toEqual({ role: 'system', content: lilaRule });
		const direction = opening.messages.findIndex(
			(message) => message.content === 'Tom: ((OOC: Generate the opening scene.))'
		);
		expect(direction).toBeGreaterThanOrEqual(0);
		expect(direction).toBeLessThan(opening.messages.length - 1);
		expect(serverDb.getMessagesByChat(chatId)).toHaveLength(0);
	});
});

afterEach(() => {
	for (const id of extraSteeringIds.splice(0)) {
		try {
			serverDb.deleteSteeringNote(id);
		} catch {
			/* best effort */
		}
	}
});

describe('group steering scope behavior', () => {
	test('explicit character B in a manual send-only chat with no next choice sees B steering and A does not', async () => {
		const chatId = 'group-steering-manual';
		insertPromptGroup(chatId);
		configurePromptGroup(chatId, { mode: 'manual', muted: ['elara'] });
		addSteering('n-elara-once', 'character', 'elara', 'ELARA-ONCE-NOTE', 'once');

		const b = await buildPromptMessages({
			chatId,
			chatMessages: [],
			speakerCharacterId: 'elara'
		});
		const bText = b.messages.map((message) => message.content).join('\n');
		expect(bText).toContain('ELARA-ONCE-NOTE');
		expect(bText).toContain('ELARA-ONLY-NOTE');
		expect(bText).not.toContain('LILA-ONLY-NOTE');
		expect(b.oneShotSteering).toEqual([{ id: 'n-elara-once', text: 'ELARA-ONCE-NOTE' }]);

		const a = await buildPromptMessages({
			chatId,
			chatMessages: [],
			speakerCharacterId: 'lila'
		});
		const aText = a.messages.map((message) => message.content).join('\n');
		expect(aText).toContain('LILA-ONLY-NOTE');
		expect(aText).toContain('GLOBAL-NOTE');
		expect(aText).not.toContain('ELARA-ONCE-NOTE');
		expect(aText).not.toContain('ELARA-ONLY-NOTE');
		expect(a.oneShotSteering).toEqual([]);

		expect((serverDb.getChat(chatId) as any).groupMode).toBe('manual');
	});

	test('version notes follow the pinned member version while chat notes belong to that group only', async () => {
		const chatId = 'group-steering-scopes';
		insertPromptGroup(chatId);
		const otherChatId = 'group-steering-other';
		insertPromptGroup(otherChatId);
		addSteering('n-lila-v1', 'version', 'lila-v1', 'LILA-V1-ONLY', 'once');
		addSteering('n-lila-v2', 'version', 'lila-v2', 'LILA-V2-ONLY', 'once');
		addSteering('n-chat-once', 'chat', chatId, 'THIS-CHAT-ONCE', 'once');

		const lilaV2 = await buildPromptMessages({
			chatId,
			chatMessages: [],
			speakerCharacterId: 'lila'
		});
		const lilaV2Text = lilaV2.messages.map((message) => message.content).join('\n');
		expect(lilaV2Text).toContain('LILA-V2-CARD');
		expect(lilaV2Text).toContain('LILA-V2-ONLY');
		expect(lilaV2Text).toContain('THIS-CHAT-ONCE');
		expect(lilaV2Text).not.toContain('LILA-V1-ONLY');
		expect(lilaV2.oneShotSteering).toEqual([
			{ id: 'n-lila-v2', text: 'LILA-V2-ONLY' },
			{ id: 'n-chat-once', text: 'THIS-CHAT-ONCE' }
		]);

		const elaraV1 = await buildPromptMessages({
			chatId,
			chatMessages: [],
			speakerCharacterId: 'elara'
		});
		const elaraText = elaraV1.messages.map((message) => message.content).join('\n');
		expect(elaraText).toContain('ELARA-ONLY-NOTE');
		expect(elaraText).toContain('THIS-CHAT-ONCE');
		expect(elaraText).not.toContain('LILA-V1-ONLY');
		expect(elaraText).not.toContain('LILA-V2-ONLY');
		expect(elaraV1.oneShotSteering).toEqual([
			{ id: 'n-chat-once', text: 'THIS-CHAT-ONCE' }
		]);

		configurePromptGroup(chatId, { pins: { lila: 'lila-v1' } });
		const lilaV1 = await buildPromptMessages({
			chatId,
			chatMessages: [],
			speakerCharacterId: 'lila'
		});
		const lilaV1Text = lilaV1.messages.map((message) => message.content).join('\n');
		expect(lilaV1Text).toContain('LILA-V1-CARD');
		expect(lilaV1Text).toContain('LILA-V1-ONLY');
		expect(lilaV1Text).toContain('THIS-CHAT-ONCE');
		expect(lilaV1Text).not.toContain('LILA-V2-ONLY');
		expect(lilaV1.oneShotSteering).toEqual([
			{ id: 'n-lila-v1', text: 'LILA-V1-ONLY' },
			{ id: 'n-chat-once', text: 'THIS-CHAT-ONCE' }
		]);

		const other = await buildPromptMessages({
			chatId: otherChatId,
			chatMessages: [],
			speakerCharacterId: 'lila'
		});
		const otherText = other.messages.map((message) => message.content).join('\n');
		expect(otherText).toContain('LILA-V2-ONLY');
		expect(otherText).not.toContain('THIS-CHAT-ONCE');
		expect(other.oneShotSteering).toEqual([{ id: 'n-lila-v2', text: 'LILA-V2-ONLY' }]);
	});
});
