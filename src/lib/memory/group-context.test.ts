import { describe, expect, test } from 'bun:test';
import type { GroupMember, Message } from '$lib/types/chat';
import type { LibraryEntryData } from '$lib/types/library';
import { expandMacros, type MacroContext } from '$lib/macros';
import { memoryGroupCast, memorySpeakerFor, type MemoryCastEntry } from './group-context';
import { buildExtractionMessages, DEFAULT_EXTRACT_TEMPLATE } from './prompts';

function member(characterId: string, position: number, label = characterId): GroupMember {
	return { characterId, characterVersionId: null, position, muted: false, label };
}

function row(overrides: Partial<Message>): Message {
	return {
		id: 'm',
		chatId: 'chat',
		parentId: null,
		role: 'assistant',
		content: 'line',
		personaId: null,
		speakerCharacterId: null,
		speakerName: null,
		branchLabel: null,
		thinking: null,
		attachments: null,
		createdAt: 0,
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
		...overrides
	};
}

describe('memorySpeakerFor: every row gets its own speaker', () => {
	const base = {
		charName: 'Narrator',
		userName: 'Tom',
		memberLabels: new Map([
			['lila', 'Lila'],
			['elara', 'Elara (2)']
		]),
		characterName: (id: string) => (id === 'gone' ? 'Departed' : undefined),
		personaName: (id: string) => (id === 'hero' ? 'Hero' : undefined)
	};

	test('a group assistant row keeps its locked group label', () => {
		expect(
			memorySpeakerFor(row({ speakerCharacterId: 'lila', speakerName: 'Lila' }), base)
		).toBe('Lila');
		expect(
			memorySpeakerFor(row({ speakerCharacterId: 'lila', speakerName: 'Lila (old)' }), base)
		).toBe('Lila (old)');
	});

	test('a row with only a speaker id resolves through the cast, then the library, then fallback', () => {
		expect(memorySpeakerFor(row({ speakerCharacterId: 'elara' }), base)).toBe('Elara (2)');
		expect(memorySpeakerFor(row({ speakerCharacterId: 'gone' }), base)).toBe('Departed');
		expect(memorySpeakerFor(row({ speakerCharacterId: 'unknown' }), base)).toBe('Narrator');
		expect(memorySpeakerFor(row({}), base)).toBe('Narrator');
	});

	test('user rows resolve their stamped persona; unattributed rows use the chat persona', () => {
		expect(memorySpeakerFor(row({ role: 'user', personaId: 'hero' }), base)).toBe('Hero');
		expect(memorySpeakerFor(row({ role: 'user', personaId: 'deleted' }), base)).toBe('Tom');
		expect(memorySpeakerFor(row({ role: 'user', personaId: null }), base)).toBe('Tom');
		expect(memorySpeakerFor(row({ role: 'system' }), base)).toBe('System');
	});
});

describe('memoryGroupCast: one shared scene context', () => {
	const data = (name: string, books: string[]): LibraryEntryData => ({
		traits: { description: `${name} card`, personality: '', background: '' },
		lorebookIds: books
	});
	const entries: MemoryCastEntry[] = [
		{ id: 'lila', type: 'character', identity: { name: 'Lila' }, data: data('Lila live', ['live-book']) },
		{ id: 'elara', type: 'character', identity: { name: 'Elara' }, data: data('Elara live', []) },
		{ id: 'hero', type: 'persona', identity: { name: 'Hero' }, data: data('Hero', ['persona-book']) }
	];
	const versions: Record<string, LibraryEntryData> = {
		'lila-v1': data('Lila pinned', ['lila-book', 'shared-book']),
		'elara-v3': data('Elara pinned', ['shared-book', 'elara-book'])
	};
	const members: GroupMember[] = [
		{ characterId: 'elara', characterVersionId: 'elara-v3', position: 1, muted: false, label: 'Elara (2)' },
		{ characterId: 'lila', characterVersionId: 'lila-v1', position: 0, muted: false, label: 'Lila' },
		{ characterId: 'missing', characterVersionId: null, position: 2, muted: true, label: 'Ghost' }
	];

	test('reads every present member from its pinned version under its group label', () => {
		const cast = memoryGroupCast(members, entries, (entry, versionId) => {
			if (versionId && versions[versionId]) return versions[versionId];
			return entry.data;
		});
		expect(cast.labels).toEqual(['Lila', 'Elara (2)', 'Ghost']);
		expect(cast.characters.map((c) => c.name)).toEqual(['Lila', 'Elara (2)']);
		expect(cast.characters.map((c) => c.traits.description)).toEqual(['Lila pinned card', 'Elara pinned card']);
		// Group order, deduped, both members' books; the missing member contributes nothing.
		expect(cast.lorebookIds).toEqual(['lila-book', 'shared-book', 'elara-book']);
	});

	test('the extraction prompt carries the whole cast and each row speaker', () => {
		const cast = memoryGroupCast(members, entries, (entry, versionId) =>
			versionId && versions[versionId] ? versions[versionId] : entry.data
		);
		const ctx: MacroContext = {
			resolvedCharacters: cast.characters,
			resolvedPersona: { name: 'Tom', traits: { description: 'Tom persona', personality: '', background: '' } },
			groupNames: cast.labels,
			groupTitle: 'Key Hunt',
			chatMessages: []
		};
		expect(expandMacros('{{char}}', ctx)).toBe('Key Hunt');
		const characterSheet = expandMacros('{{character}}', ctx);
		expect(characterSheet).toContain('**Name:** Lila');
		expect(characterSheet).toContain('Lila pinned');
		expect(characterSheet).toContain('**Name:** Elara (2)');
		expect(characterSheet).toContain('Elara pinned');

		const messages = buildExtractionMessages(DEFAULT_EXTRACT_TEMPLATE, {
			character: characterSheet,
			persona: 'Tom persona',
			deep: [],
			recent: [],
			batch: [
				{ id: 'u', parentId: null, role: 'user', content: 'Who has the key?', speaker: 'Tom' },
				{ id: 'a', parentId: 'u', role: 'assistant', content: 'I do.', speaker: 'Lila' }
			]
		});
		const prompt = messages.map((m) => m.content).join('\n');
		expect(prompt).toContain('Lila pinned');
		expect(prompt).toContain('Elara pinned');
		expect(prompt).toContain('Tom: Who has the key?');
		expect(prompt).toContain('Lila: I do.');
	});
});
