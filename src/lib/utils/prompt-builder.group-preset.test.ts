/**
 * Group preset default through the real prompt builder and chat-setup resolver.
 *
 * The bundled Standard Chungus and Standard Chungus Group JSON files are loaded as the
 * preset library, the server database holds real chat rows, and only the IO seams around
 * them (preset transport, model target, memory, controls storage) are stubbed.
 *
 * Throwaway data dir only; no real user data.
 */
import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_LOREBOOK_GLOBAL_SETTINGS } from '$lib/lorebook/types';

const identity = <T>(value?: T): T | undefined => value;
(globalThis as unknown as { $state: unknown }).$state = Object.assign(identity, {
	raw: identity,
	snapshot: <T>(value: T): T => (value === undefined ? value : (structuredClone(value) as T))
});
(globalThis as unknown as { $derived: unknown }).$derived = Object.assign(identity, {
	by: <T>(fn: () => T): T => fn()
});

let dataDir: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let serverDb: any;
let presetsById: Record<string, any> = {};
let appActiveId = 'standard_chungus';

const readDefault = (name: string) =>
	JSON.parse(readFileSync(join(import.meta.dir, '../../../defaults/presets', name), 'utf8'));
const standardDefault = readDefault('standard_chungus.json');
const groupDefault = readDefault('standard_chungus_group.json');

const realDatabase = { ...(await import('$lib/services/database')) };
const realPresets = { ...(await import('$lib/services/presets.svelte')) };
const realPresetControls = { ...(await import('$lib/stores/presetControls.svelte')) };
const realMemory = { ...(await import('$lib/memory/store.svelte')) };
const realLorebookSettings = { ...(await import('$lib/lorebook/settings.svelte')) };
const realRegexRules = { ...(await import('$lib/stores/regex-rules.svelte')) };
const realFeaturePrompts = { ...(await import('$lib/stores/featurePrompts.svelte')) };
const realProvider = { ...(await import('$lib/services/llm/provider')) };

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
	presetService: {
		initialize: async () => {},
		getEffective: (id: string) => presetsById[id] ?? null,
		getActiveEffectivePreset: () => presetsById[appActiveId] ?? null,
		getActivePresetId: () => appActiveId
	}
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
		steeringEnabled: false,
		steeringDefaults: { depth: 0, role: 'system' },
		promptFor: () => ''
	}
}));
mock.module('$lib/services/llm/provider', () => ({
	...realProvider,
	llmService: {
		modelFor: () => 'gpt-4o',
		getPromptPostProcessing: () => 'none',
		getPromptPlaceholder: () => '',
		getPromptTokenBudget: () => 100_000
	}
}));

const { buildPromptMessages } = await import('./prompt-builder');
const { chatPreset, GROUP_DEFAULT_PRESET_ID } = await import('./chat-setup');

const now = 1_700_000_000_000;

function character(id: string, name: string, description: string): void {
	const traits = { description, exampleDialogue: '' };
	serverDb.insertLibraryEntry({
		id,
		type: 'character',
		identity: { name, tags: [] },
		data: { traits, lorebookIds: [] },
		defaultVersionId: `${id}-v1`,
		isFavorite: false,
		createdAt: now,
		updatedAt: now
	});
	serverDb.insertCharacterVersion({
		id: `${id}-v1`,
		entryId: id,
		name: 'v1',
		data: { traits, lorebookIds: [] },
		createdAt: now,
		updatedAt: now
	});
}

function seed(): void {
	serverDb.insertLibraryEntry({
		id: 'tom',
		type: 'persona',
		identity: { name: 'Tom', tags: [] },
		data: { traits: { description: 'TOM-PERSONA', exampleDialogue: '' }, lorebookIds: [] },
		isFavorite: false,
		createdAt: now,
		updatedAt: now
	});
	serverDb.setSetting('activePersonaId', 'tom');
	character('lila', 'Lila', 'LILA-CARD');
	character('elara', 'Elara', 'ELARA-CARD');

	const groupChat = (id: string, featureState: string | null) => ({
		id,
		title: 'Group story',
		createdAt: now,
		updatedAt: now,
		rootMessageId: null,
		activeLeafId: null,
		canonLeafId: null,
		settings: null,
		characterId: null,
		characterVersionId: null,
		isFavorite: false,
		featureState,
		groupMode: 'rotate'
	});
	serverDb.insertGroupChat(groupChat('group-default', null), ['lila', 'elara']);
	serverDb.insertGroupChat(
		groupChat('group-standard', JSON.stringify({ preset: 'standard_chungus' })),
		['lila', 'elara']
	);
	serverDb.insertGroupChat(
		groupChat('group-custom', JSON.stringify({ preset: 'custom-preset' })),
		['lila', 'elara']
	);
	serverDb.insertChat({
		id: 'single-standard',
		title: 'Single story',
		createdAt: now,
		updatedAt: now,
		rootMessageId: null,
		activeLeafId: null,
		canonLeafId: null,
		settings: null,
		characterId: 'lila',
		characterVersionId: 'lila-v1'
	});
}

beforeAll(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'chungus-group-preset-'));
	process.env.CHUNGUS_DATA_DIR = dataDir;
	({ serverDb } = await import('../../../server/db'));
	serverDb.closeForTests();
	seed();
});

beforeEach(() => {
	appActiveId = 'standard_chungus';
	presetsById = {
		standard_chungus: { id: 'standard_chungus', ...structuredClone(standardDefault) },
		standard_chungus_group: { id: 'standard_chungus_group', ...structuredClone(groupDefault) },
		'custom-preset': {
			id: 'custom-preset',
			name: 'Custom',
			items: [
				{
					id: 'custom-item',
					name: '',
					role: 'system',
					content: 'CUSTOM-GROUP-PRESET-MARKER',
					enabled: true,
					note: 'Custom override verification.'
				}
			],
			controls: [],
			pruneEmptyBlocks: false
		}
	};
});

afterAll(() => {
	mock.module('$lib/services/database', () => realDatabase);
	mock.module('$lib/services/presets.svelte', () => realPresets);
	mock.module('$lib/stores/presetControls.svelte', () => realPresetControls);
	mock.module('$lib/memory/store.svelte', () => realMemory);
	mock.module('$lib/lorebook/settings.svelte', () => realLorebookSettings);
	mock.module('$lib/stores/regex-rules.svelte', () => realRegexRules);
	mock.module('$lib/stores/featurePrompts.svelte', () => realFeaturePrompts);
	mock.module('$lib/services/llm/provider', () => realProvider);
	serverDb?.closeForTests();
	try {
		rmSync(dataDir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
});

describe('group preset default through the real builder', () => {
	test('an unpinned group builds Standard Chungus Group without conflicting narrator/side-character instructions', async () => {
		expect(chatPreset(serverDb.getChat('group-default'))?.id).toBe(GROUP_DEFAULT_PRESET_ID);
		const built = await buildPromptMessages({
			chatId: 'group-default',
			chatMessages: [],
			speakerCharacterId: 'lila'
		});
		const text = built.messages.map((message) => message.content).join('\n');

		expect(text).toContain("You write one active character's turn");
		expect(text).toContain("One reply is one turn: write only Lila's next beat");
		expect(text).toContain("Other group members are never yours to control");
		expect(text).toContain('One reply is one turn');
		expect(text).toContain("third person limited from inside the active speaker's point of view");
		expect(text).toContain('250 to 450 words');
		expect(text).toContain('Play outcomes straight');
		expect(text).toContain('Other group members are people too');
		expect(text).toContain('Reply only as Lila, exactly one turn.');
		expect(text).not.toContain('You play everything else');
		expect(text).not.toContain('every side character');
		expect(text).not.toContain('the world itself');
		expect(text).not.toContain('Set the stage');
		expect(text).not.toContain('Give NPCs dialogue');
		expect(text).not.toContain('{{');
	});

	test('single chat keeps Standard Chungus and explicit group overrides win', async () => {
		expect(chatPreset(serverDb.getChat('single-standard'))?.id).toBe('standard_chungus');
		const single = await buildPromptMessages({
			chatId: 'single-standard',
			chatMessages: []
		});
		const singleText = single.messages.map((message) => message.content).join('\n');
		expect(singleText).toContain(
			'You play everything else: Lila, every side character, and the world itself'
		);
		expect(singleText).not.toContain("You write one active character's turn");

		const groupStandard = await buildPromptMessages({
			chatId: 'group-standard',
			chatMessages: [],
			speakerCharacterId: 'lila'
		});
		const standardText = groupStandard.messages.map((message) => message.content).join('\n');
		expect(standardText).toContain(
			'You play everything else: Lila, every side character, and the world itself'
		);
		expect(standardText).not.toContain("You write one active character's turn");

		expect(chatPreset(serverDb.getChat('group-custom'))?.id).toBe('custom-preset');
		const custom = await buildPromptMessages({
			chatId: 'group-custom',
			chatMessages: [],
			speakerCharacterId: 'lila'
		});
		const customText = custom.messages.map((message) => message.content).join('\n');
		expect(customText).toContain('CUSTOM-GROUP-PRESET-MARKER');
		expect(customText).not.toContain("You write one active character's turn");
	});

	test('an edited effective group preset is what the group resolves to', async () => {
		const edited = structuredClone(groupDefault);
		edited.items.push({
			id: 'edited-marker',
			name: 'Edited',
			role: 'system',
			content: 'EDITED-GROUP-PRESET-MARKER',
			enabled: true,
			note: ''
		});
		presetsById.standard_chungus_group = { id: 'standard_chungus_group', ...edited };

		const built = await buildPromptMessages({
			chatId: 'group-default',
			chatMessages: [],
			speakerCharacterId: 'lila'
		});
		expect(built.messages.map((message) => message.content).join('\n')).toContain(
			'EDITED-GROUP-PRESET-MARKER'
		);
	});
});
