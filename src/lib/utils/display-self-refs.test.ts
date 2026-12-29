import { describe, expect, test } from 'bun:test';
import type { Chat, Message } from '$lib/types/chat';
import { buildDisplayMacroContext, expandDisplayMessage } from '$lib/utils/display-self-refs';

const chat = (overrides: Partial<Chat> = {}): Chat => ({
	id: 'chat',
	title: 'Lila, Elara - 2026-01-01',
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
	groupMode: null,
	groupRev: 0,
	groupMembers: [],
	...overrides
});

const message = (role: Message['role'], speakerName: string | null = null): Message =>
	({
		id: 'm',
		chatId: 'chat',
		parentId: null,
		role,
		content: '',
		personaId: null,
		speakerCharacterId: null,
		speakerName,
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
	}) as Message;

describe('display self refs', () => {
	test('group assistant turns use their own recorded label and user turns the group title', () => {
		const group = chat({
			groupMode: 'rotate',
			groupMembers: [
				{ characterId: 'lila', characterVersionId: null, position: 0, muted: false, label: 'Lila' },
				{ characterId: 'elara', characterVersionId: null, position: 1, muted: false, label: 'Elara' }
			]
		});
		const lilaMessage = { ...message('assistant', 'Lila'), speakerCharacterId: 'lila' };
		const context = buildDisplayMacroContext({
			chat: group,
			personaName: 'Tom',
			speakerCharacterId: 'lila',
			speakerName: 'Lila'
		});
		expect(expandDisplayMessage('{{char}} greets {{user}}.', lilaMessage, context)).toBe(
			'Lila greets Tom.'
		);
		const user = message('user');
		expect(expandDisplayMessage('{{char}}: the key?', user, context)).toBe(
			'Lila, Elara - 2026-01-01: the key?'
		);
	});

	test('a historical speaker label survives after the member leaves the cast', () => {
		const group = chat({
			groupMode: 'manual',
			groupMembers: [
				{ characterId: 'elara', characterVersionId: null, position: 0, muted: false, label: 'Elara' }
			]
		});
		const old = { ...message('assistant', 'Lila (old)'), speakerCharacterId: 'lila' };
		const context = buildDisplayMacroContext({
			chat: group,
			personaName: 'Tom',
			speakerCharacterId: 'lila',
			speakerName: 'Lila (old)'
		});
		expect(expandDisplayMessage('{{char}} speaks.', old, context)).toBe('Lila (old) speaks.');
	});

	test('single chats keep the bound character name', () => {
		const single = chat({ characterId: 'lila' });
		const context = buildDisplayMacroContext({
			chat: single,
			personaName: 'Tom',
			characterName: 'Lila'
		});
		expect(expandDisplayMessage('{{char}} and {{user}}', message('assistant'), context)).toBe(
			'Lila and Tom'
		);
	});
});
