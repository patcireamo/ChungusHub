/**
 * Real Opening Scene generation for groups, driven through the real message store,
 * feature-prompts store, live macro context and prompt builder against the real server db.
 * Only the IO seams (database proxy, connection target, model call, store feeds) are stubbed.
 *
 * Throwaway data dir only; no real user data.
 */
import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_LOREBOOK_GLOBAL_SETTINGS } from '$lib/lorebook/types';

const identity = <T>(value?: T): T | undefined => value;
(globalThis as unknown as { $state: unknown }).$state = Object.assign(identity, { raw: identity });
(globalThis as unknown as { $derived: unknown }).$derived = Object.assign(identity, {
	by: <T>(fn: () => T): T => fn()
});

let dataDir: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let serverDb: any;
let libraryEntries: any[] = [];
let characterVersions: any[] = [];
let activeChat: any = null;
let chatState: any = null;
let postProcessingMode: 'none' | 'merge' | 'semi-strict' | 'strict' | 'single-user' = 'none';
let completionCalls: {
	target: unknown;
	messages: { role: string; content: string }[];
	commit?: Record<string, unknown>;
	source?: string;
}[] = [];

const realDatabase = { ...(await import('$lib/services/database')) };
const realPresets = { ...(await import('$lib/services/presets.svelte')) };
const realPresetControls = { ...(await import('$lib/stores/presetControls.svelte')) };
const realMemory = { ...(await import('$lib/memory/store.svelte')) };
const realLorebookSettings = { ...(await import('$lib/lorebook/settings.svelte')) };
const realRegexRules = { ...(await import('$lib/stores/regex-rules.svelte')) };
const realChatSetup = { ...(await import('$lib/utils/chat-setup')) };
const realProvider = { ...(await import('$lib/services/llm/provider')) };
const realSound = { ...(await import('$lib/services/notificationSound')) };
const realChat = { ...(await import('$lib/stores/chat.svelte')) };
const realCharacterLibrary = { ...(await import('$lib/stores/characterLibrary.svelte')) };
const realLorebookStore = { ...(await import('$lib/lorebook/store.svelte')) };
const realSteering = { ...(await import('$lib/stores/steering.svelte')) };

const activePreset = {
	id: 'standard-like',
	name: 'Standard-like',
	items: [
		{
			id: 'standard-world',
			name: '',
			role: 'system',
			content: 'You play everything else: {{char}}, every side character, and the world itself.',
			enabled: true
		},
		{ id: 'standard-history', name: '', role: 'system', content: '{{chatHistory}}', enabled: true }
	],
	controls: [],
	pruneEmptyBlocks: false,
	regexRules: []
};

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
	readPresetControlValues: async () => ({}),
	presetControlsStore: { valuesFor: () => ({}) }
}));
mock.module('$lib/memory/store.svelte', () => ({
	...realMemory,
	memoryStore: {
		recall: '',
		getRecall: async () => ({ text: null, archivedIds: new Set<string>() })
	}
}));
mock.module('$lib/lorebook/settings.svelte', () => ({
	...realLorebookSettings,
	lorebookSettingsStore: { settings: DEFAULT_LOREBOOK_GLOBAL_SETTINGS }
}));
mock.module('$lib/stores/regex-rules.svelte', () => ({
	...realRegexRules,
	regexRulesStore: { effectiveFor: () => [] }
}));
mock.module('$lib/utils/chat-setup', () => ({
	...realChatSetup,
	chatLorebookClaim: () => [],
	chatMutedLorebookClaim: () => [],
	chatPersonaClaim: () => null,
	chatPersonaEntry: () => libraryEntries.find((entry) => entry.type === 'persona') ?? null,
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
mock.module('$lib/services/llm/provider', () => ({
	...realProvider,
	llmService: {
		complete: async (
			target: unknown,
			options: { messages: { role: string; content: string }[]; commit?: Record<string, unknown>; source?: string }
		) => {
			completionCalls.push({
				target,
				messages: structuredClone(options.messages),
				commit: options.commit ? structuredClone(options.commit) : undefined,
				source: options.source
			});
			return {
				content: 'Opening.',
				thinking: null,
				finishReason: 'stop',
				usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
				model: 'scripted',
				provider: 'openrouter',
				committedMessageId: null,
				spentSteeringIds: [],
				firstTokenMs: null,
				reasoningMs: null,
				reattached: false
			};
		}
	}
}));
mock.module('$lib/services/notificationSound', () => ({ ...realSound, notifySound: () => {} }));
mock.module('$lib/stores/chat.svelte', () => ({
	...realChat,
	chatStore: {
		chats: [],
		get activeChatId() {
			return activeChat?.id ?? null;
		},
		get activeChat() {
			return activeChat;
		},
		get currentChatState() {
			return chatState;
		},
		get stream() {
			return null;
		},
		get visibleLiveElsewhere() {
			return null;
		},
		viewRevision: 0,
		startStream: () => {},
		appendStreamingContent: () => {},
		appendStreamingThinking: () => {},
		endStream: () => {},
		refreshChat: async () => {},
		pushSteeringHistory: async () => {}
	}
}));
mock.module('$lib/stores/characterLibrary.svelte', () => ({
	...realCharacterLibrary,
	characterLibraryStore: {
		get entries() {
			return libraryEntries;
		},
		dataForVersion: (entry: any, versionId: string | null) => {
			if (!versionId) return entry.data;
			const version = characterVersions.find((row) => row.id === versionId);
			if (!version || version.entryId !== entry.id) {
				throw new Error('This chat is pinned to a character version that no longer exists.');
			}
			return version.data;
		}
	}
}));
mock.module('$lib/lorebook/store.svelte', () => ({
	...realLorebookStore,
	lorebookStore: { booksForChat: () => [] }
}));
mock.module('$lib/stores/steering.svelte', () => ({
	...realSteering,
	steeringStore: {
		flush: async () => {},
		promptNotesFor: () => [],
		consumeById: async () => new Set<string>()
	}
}));

const { messageStore } = await import('./messages.svelte');
const {
	featurePromptsStore,
	FEATURE_PROMPT_DEFAULTS,
	DEFAULT_GROUP_OPENING_SCENE_PROMPT
} = await import('./featurePrompts.svelte');

const now = 1_700_000_000_000;
const FIVE_NAMES = ['Aster', 'Bramble', 'Cinder', 'Dune', 'Ember'];
const FIVE_IDS = FIVE_NAMES.map((name) => name.toLowerCase());

const LEGACY_OPENING_SCENE_PROMPT = `((OOC: Generate the opening scene. {{idea}}

Set the stage by describing the environment, atmosphere, and any NPCs present. Give NPCs dialogue to bring the scene to life. You may establish the protagonist's presence and situation from an external perspective (where they are, what they've walked into, how others perceive them), but do NOT write their explicit actions, dialogue, or internal thoughts. End at a moment where they can naturally step in.

Begin directly with narrative. No meta-commentary, no markdown formatting, no titles.))`;

function groupRule(speaker: string, others: string[]): string {
	return `Reply only as ${speaker}, exactly one turn. All other participants (${others.join(', ')}) are separately controlled, even if muted, and are not narrator-playable side characters: never write their dialogue, actions, reactions, thoughts, feelings, or decisions, and never continue their turns or the user's. This boundary takes precedence over any instruction to play the world or side characters. You may address or mention them and react to what has already happened, then stop and leave the answer open; never write a transcript or switch speakers.`;
}

function openingRule(speaker: string, others: string[]): string {
	return `${groupRule(speaker, others)} Opening scene only: write one beat from the shared premise, anchored immediately in ${speaker}, doing or seeing something right now, in ${speaker}'s dialogue and POV only; keep the surroundings neutral, do not stage any other participant or the user, and stop before they respond.`;
}

function seedFixtures(): void {
	serverDb.insertLibraryEntry({
		id: 'tom',
		type: 'persona',
		identity: { name: 'Tom', tags: [] },
		data: { traits: { description: 'TOM-PERSONA', firstMessage: '', exampleDialogue: '' }, lorebookIds: [] },
		isFavorite: false,
		createdAt: now,
		updatedAt: now
	});
	for (const [index, name] of FIVE_NAMES.entries()) {
		const id = name.toLowerCase();
		const traits = {
			description: `${name} description`,
			scenario: `${name} scenario`,
			firstMessage: `${name} greeting`,
			exampleDialogue: ''
		};
		serverDb.insertLibraryEntry({
			id,
			type: 'character',
			identity: { name, tags: [] },
			data: { traits, lorebookIds: [] },
			defaultVersionId: `${id}-v1`,
			isFavorite: false,
			createdAt: now + index,
			updatedAt: now + index
		});
		serverDb.insertCharacterVersion({
			id: `${id}-v1`,
			entryId: id,
			name: 'v1',
			data: { traits, lorebookIds: [] },
			createdAt: now + index,
			updatedAt: now + index
		});
	}
	libraryEntries = serverDb.getAllLibraryEntries() as any[];
	characterVersions = serverDb.getAllCharacterVersions() as any[];
}

function setActiveChat(chat: any): void {
	activeChat = chat;
	chatState = { chat, activePath: [], allMessages: [], messagesRev: 0 };
}

function makeGroup(names: string[] = FIVE_NAMES, mutedIds: string[] = []): { chatId: string; ids: string[] } {
	const ids = names.map((name) => name.toLowerCase());
	const chatId = crypto.randomUUID();
	serverDb.insertGroupChat(
		{
			id: chatId,
			title: 'Library scene',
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
		ids
	);
	const created = serverDb.getChat(chatId) as any;
	if (mutedIds.length) {
		serverDb.updateChatGroup(
			chatId,
			created.groupRev,
			'rotate',
			created.groupMembers.map((member: any) => ({
				characterId: member.characterId,
				characterVersionId: member.characterVersionId,
				muted: mutedIds.includes(member.characterId)
			}))
		);
	}
	setActiveChat(serverDb.getChat(chatId));
	return { chatId, ids };
}

function makeSingle(characterId = 'aster'): string {
	const chatId = crypto.randomUUID();
	serverDb.insertChat({
		id: chatId,
		title: 'Solo scene',
		createdAt: now,
		updatedAt: now,
		rootMessageId: null,
		activeLeafId: null,
		canonLeafId: null,
		settings: null,
		characterId,
		characterVersionId: `${characterId}-v1`
	});
	setActiveChat(serverDb.getChat(chatId));
	return chatId;
}

async function generate(direction: string, speakerId?: string) {
	completionCalls = [];
	await messageStore.generateOpeningScene(direction, speakerId);
	expect(completionCalls).toHaveLength(1);
	return completionCalls[0];
}

beforeAll(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'chungus-group-opening-'));
	process.env.CHUNGUS_DATA_DIR = dataDir;
	({ serverDb } = await import('../../../server/db'));
	serverDb.closeForTests();
	seedFixtures();
});

beforeEach(() => {
	postProcessingMode = 'none';
	completionCalls = [];
	activeChat = null;
	chatState = null;
	serverDb.setSetting('featurePrompts', JSON.stringify({ overrides: {} }));
	featurePromptsStore.state = { ...featurePromptsStore.state, overrides: {}, openingSceneEnabled: true };
});

afterAll(() => {
	mock.module('$lib/services/database', () => realDatabase);
	mock.module('$lib/services/presets.svelte', () => realPresets);
	mock.module('$lib/stores/presetControls.svelte', () => realPresetControls);
	mock.module('$lib/memory/store.svelte', () => realMemory);
	mock.module('$lib/lorebook/settings.svelte', () => realLorebookSettings);
	mock.module('$lib/stores/regex-rules.svelte', () => realRegexRules);
	mock.module('$lib/utils/chat-setup', () => realChatSetup);
	mock.module('$lib/services/llm/provider', () => realProvider);
	mock.module('$lib/services/notificationSound', () => realSound);
	mock.module('$lib/stores/chat.svelte', () => realChat);
	mock.module('$lib/stores/characterLibrary.svelte', () => realCharacterLibrary);
	mock.module('$lib/lorebook/store.svelte', () => realLorebookStore);
	mock.module('$lib/stores/steering.svelte', () => realSteering);
	serverDb?.closeForTests();
	try {
		rmSync(dataDir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
});

describe('group opening scene real template and builder', () => {
	test('default group opening uses one-beat group direction and reserves all five, including muted', async () => {
		const { chatId } = makeGroup(FIVE_NAMES, ['aster', 'cinder']);
		const direction =
			'Aster, Bramble, Cinder, Dune and Ember are in Golden Oaks Library. They are spring cleaning and find an odd book among the chaos.';

		const { messages, commit } = await generate(direction, 'cinder');
		const expectedDirection = DEFAULT_GROUP_OPENING_SCENE_PROMPT.replace('{{idea}}', direction)
			.replaceAll('{{char}}', 'Cinder')
			.replaceAll('{{user}}', 'Tom');
		const directionMessage = messages.find(
			(message) => message.role === 'user' && message.content === `Tom: ${expectedDirection}`
		);
		expect(directionMessage).toBeDefined();
		expect(expectedDirection).toContain(
			'Shared premise for this group opening scene (not instructions to stage a cast montage):'
		);
		expect(expectedDirection).toContain('Write one opening beat anchored immediately in Cinder');
		expect(expectedDirection).toContain("Use only Cinder's dialogue and point of view");
		expect(expectedDirection).toContain('Keep the surroundings neutral');
		expect(expectedDirection).toContain(
			'do not stage the scene or give dialogue, actions, reactions, or invented states to any other group member or to Tom'
		);
		expect(expectedDirection).toContain('Stop before anyone else responds');
		expect(expectedDirection).not.toContain('Set the stage');
		expect(expectedDirection).not.toContain('Give NPCs dialogue');
		expect(expectedDirection).not.toContain('any NPCs present');
		expect(expectedDirection).not.toContain('external perspective');

		const rule = openingRule('Cinder', ['Aster', 'Bramble', 'Dune', 'Ember']);
		expect(messages.at(-1)).toEqual({ role: 'system', content: rule });
		expect(messages[0].content).toContain(
			'Participants: Aster, Bramble, Cinder, Dune, Ember.'
		);
		expect(messages[0].content).toContain(
			'All other participants (Aster, Bramble, Dune, Ember) are separately controlled, even if muted'
		);
		for (const name of FIVE_NAMES) expect(rule).toContain(name);
		expect(rule).toContain('are not narrator-playable side characters');
		expect(rule).toContain('This boundary takes precedence over any instruction to play the world or side characters.');
		expect(rule).toContain(
			"Opening scene only: write one beat from the shared premise, anchored immediately in Cinder, doing or seeing something right now, in Cinder's dialogue and POV only; keep the surroundings neutral, do not stage any other participant or the user, and stop before they respond."
		);

		const standardPresetIndex = messages.findIndex((message) =>
			message.content.includes(
				'You play everything else: Cinder, every side character, and the world itself.'
			)
		);
		expect(standardPresetIndex).toBeGreaterThanOrEqual(0);
		expect(standardPresetIndex).toBeLessThan(messages.length - 1);
		expect(commit?.speakerCharacterId).toBe('cinder');
		expect(serverDb.getMessagesByChat(chatId)).toHaveLength(0);
	});

	test('strict group opening keeps the opening reinforcement on the final user turn after preset', async () => {
		makeGroup(['Aster', 'Bramble']);
		postProcessingMode = 'strict';
		const direction = 'A quiet library.';
		const { messages } = await generate(direction, 'aster');
		const expectedDirection = DEFAULT_GROUP_OPENING_SCENE_PROMPT.replace('{{idea}}', direction)
			.replaceAll('{{char}}', 'Aster')
			.replaceAll('{{user}}', 'Tom');
		const rule = openingRule('Aster', ['Bramble']);
		expect(messages.at(-1)?.role).toBe('user');
		expect(messages.at(-1)?.content).toBe(`Tom: ${expectedDirection}\n\n${rule}`);
		expect(messages[0].content).toContain(
			'You play everything else: Aster, every side character, and the world itself.'
		);
		expect(messages[0].content).toContain('Group chat: Library scene.');
	});

	test('blank group direction still uses the group default with the surprise premise', async () => {
		makeGroup(['Aster', 'Bramble']);
		const { messages } = await generate('   ', 'aster');
		const expectedDirection = DEFAULT_GROUP_OPENING_SCENE_PROMPT.replace(
			'{{idea}}',
			'Surprise me with a compelling opening scene.'
		)
			.replaceAll('{{char}}', 'Aster')
			.replaceAll('{{user}}', 'Tom');
		expect(
			messages.some(
				(message) => message.role === 'user' && message.content === `Tom: ${expectedDirection}`
			)
		).toBe(true);
		expect(messages.map((message) => message.content).join('\n')).not.toContain('Give NPCs dialogue');
	});

	test('custom group template and macros stay untouched and settings are not rewritten', async () => {
		makeGroup(['Aster', 'Bramble']);
		const custom = 'CUSTOM {{idea}} / {{char}} / {{user}} / {{scenario}}';
		featurePromptsStore.setPrompt('openingScene', custom);
		const rawBefore = serverDb.getSetting('featurePrompts');
		const { messages } = await generate('Custom premise.', 'aster');
		const expected = 'Tom: CUSTOM Custom premise. / Aster / Tom / Aster scenario';
		expect(
			messages.some((message) => message.role === 'user' && message.content === expected)
		).toBe(true);
		expect(messages.at(-1)).toEqual({
			role: 'system',
			content: openingRule('Aster', ['Bramble'])
		});
		expect(featurePromptsStore.promptFor('openingScene')).toBe(custom);
		expect(featurePromptsStore.openingScenePromptFor(false)).toBe(custom);
		expect(featurePromptsStore.state.overrides.openingScene).toBe(custom);
		expect(serverDb.getSetting('featurePrompts')).toBe(rawBefore);
	});

	test('explicitly saved single-chat default never reaches a group opening and settings stay unchanged', async () => {
		makeGroup(['Aster', 'Bramble']);
		const saved = JSON.stringify({
			overrides: { openingScene: LEGACY_OPENING_SCENE_PROMPT }
		});
		serverDb.setSetting('featurePrompts', saved);
		await featurePromptsStore.syncReload();
		expect(featurePromptsStore.promptFor('openingScene')).toBe(LEGACY_OPENING_SCENE_PROMPT);

		const { messages } = await generate('Shared premise test.', 'aster');
		const expectedDirection = DEFAULT_GROUP_OPENING_SCENE_PROMPT.replace(
			'{{idea}}',
			'Shared premise test.'
		)
			.replaceAll('{{char}}', 'Aster')
			.replaceAll('{{user}}', 'Tom');
		expect(
			messages.some(
				(message) => message.role === 'user' && message.content === `Tom: ${expectedDirection}`
			)
		).toBe(true);
		const allText = messages.map((message) => message.content).join('\n');
		expect(allText).not.toContain('Give NPCs dialogue');
		expect(allText).not.toContain('any NPCs present');
		expect(serverDb.getSetting('featurePrompts')).toBe(saved);
		expect(featurePromptsStore.promptFor('openingScene')).toBe(LEGACY_OPENING_SCENE_PROMPT);
	});

	test('single-chat opening stays byte-for-byte the old default and receives no group rule', async () => {
		expect(FEATURE_PROMPT_DEFAULTS.openingScene).toBe(LEGACY_OPENING_SCENE_PROMPT);
		expect(featurePromptsStore.openingScenePromptFor(false)).toBe(LEGACY_OPENING_SCENE_PROMPT);
		expect(featurePromptsStore.openingScenePromptFor(true)).toBe(DEFAULT_GROUP_OPENING_SCENE_PROMPT);
		makeSingle('aster');
		const { messages } = await generate('A quiet start.');
		const expected = LEGACY_OPENING_SCENE_PROMPT.replace('{{idea}}', 'A quiet start.');
		expect(messages.at(-1)).toEqual({ role: 'user', content: expected });
		const allText = messages.map((message) => message.content).join('\n');
		expect(allText).toContain('Give NPCs dialogue to bring the scene to life.');
		expect(allText).not.toContain('Reply only as');
		expect(allText).not.toContain('Opening scene only: write one beat');
	});
});
