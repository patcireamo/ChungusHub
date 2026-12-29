/**
 * Group generation, driven through the real message store and the real server database,
 * with the prompt builder and model call stubbed. Covers planning, round execution,
 * Stop, review, reply-now, manual inserts, opening selection, retries and steering spend.
 */
import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BuiltPrompt, PromptBuildContext } from '$lib/utils/prompt-builder';
import { EMPTY_LOREBOOK_TRACE } from '$lib/lorebook/types';

const identity = <T>(value?: T): T | undefined => value;
(globalThis as unknown as { $state: unknown }).$state = Object.assign(identity, { raw: identity });
(globalThis as unknown as { $derived: unknown }).$derived = Object.assign(identity, {
	by: <T>(fn: () => T): T => fn()
});

let dataDir: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let serverDb: any;

const realDatabase = { ...(await import('$lib/services/database')) };
const realTransport = { ...(await import('$lib/services/transport')) };
const realMemory = { ...(await import('$lib/memory/store.svelte')) };
const realProvider = { ...(await import('$lib/services/llm/provider')) };
const realBuilder = { ...(await import('$lib/utils/prompt-builder')) };
const realSound = { ...(await import('$lib/services/notificationSound')) };
const realHold = { ...(await import('$lib/stores/promptHold.svelte')) };
const realLiveMacro = { ...(await import('$lib/utils/live-macro-context')) };

beforeAll(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'chungus-group-generation-'));
	process.env.CHUNGUS_DATA_DIR = dataDir;
	({ serverDb } = await import('../../../server/db'));
	serverDb.closeForTests();
});

afterAll(() => {
	mock.module('$lib/services/database', () => realDatabase);
	mock.module('$lib/services/transport', () => realTransport);
	mock.module('$lib/memory/store.svelte', () => realMemory);
	mock.module('$lib/services/llm/provider', () => realProvider);
	mock.module('$lib/utils/prompt-builder', () => realBuilder);
	mock.module('$lib/services/notificationSound', () => realSound);
	mock.module('$lib/stores/promptHold.svelte', () => realHold);
	mock.module('$lib/utils/live-macro-context', () => realLiveMacro);
	serverDb.closeForTests();
	try {
		rmSync(dataDir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
});

type Behavior = {
	content?: string;
	finishReason?: 'stop' | 'length' | 'cancelled' | 'error';
	reattached?: boolean;
	throwError?: string;
	beforeCommit?: () => void | Promise<void>;
	afterCommit?: () => void;
};

let behaviors: Behavior[] = [];
let promptSteering: { id: string; text: string }[][] = [];
let prompts: PromptBuildContext[] = [];
let reviewBeforeReturn: (() => void | Promise<void>) | null = null;
let calls: {
	source?: string;
	commit?: Record<string, unknown>;
	speakerInStream: string | null;
	roundProgress: string | null;
	messages: unknown;
}[] = [];
let reviewCalls: { gate: string; messages: unknown }[] = [];
let reviewCancelOn = 0;
let armedGates = new Set<string>();
let statusRunning: {
	chatId: string;
	requestId: string;
	runningMs: number;
	speakerCharacterId?: string | null;
	speakerName?: string | null;
}[] = [];

mock.module('$lib/services/database', () => ({
	...realDatabase,
	db: new Proxy(
		{},
		{
			get: (_, name: string) =>
				async (...args: unknown[]) =>
					structuredClone(serverDb[name](...args))
		}
	)
}));
mock.module('$lib/services/transport', () => ({
	...realTransport,
	llmStatus: async () => statusRunning,
	stopGeneration: () => {}
}));
mock.module('$lib/memory/store.svelte', () => ({
	...realMemory,
	memoryStore: {
		activeChatId: null,
		enabled: false,
		loadForChat: async () => {},
		syncForPath: async () => {},
		clear: () => {},
		invalidateMessage: async () => false,
		maintainAfterTurn: () => {}
	}
}));
mock.module('$lib/services/notificationSound', () => ({ ...realSound, notifySound: () => {} }));
mock.module('$lib/stores/promptHold.svelte', () => ({
	...realHold,
	promptHoldStore: {
		get holding() {
			return false;
		},
		armed: (gate: string) => armedGates.has(gate),
		review: async (gate: unknown, messages: unknown) => {
			reviewCalls.push({ gate: String(gate), messages });
			if (reviewBeforeReturn) {
				const hook = reviewBeforeReturn;
				reviewBeforeReturn = null;
				await hook();
			}
			if (armedGates.has(String(gate)) && reviewCalls.length === reviewCancelOn) return null;
			return messages;
		}
	}
}));
mock.module('$lib/utils/prompt-builder', () => ({
	...realBuilder,
	buildPromptMessages: async (context: PromptBuildContext): Promise<BuiltPrompt> => {
		prompts.push(context);
		return {
			messages: [{ role: 'user', content: `prompt ${prompts.length}` }],
			target: 'primary',
			lorebook: EMPTY_LOREBOOK_TRACE,
			oneShotSteering: promptSteering.shift() ?? []
		};
	}
}));
mock.module('$lib/services/llm/provider', () => ({
	...realProvider,
	llmService: {
		complete: async (
			target: unknown,
			options: { source?: string; commit?: Record<string, unknown>; messages: unknown }
		) => {
			calls.push({
				source: options.source,
				commit: options.commit ? structuredClone(options.commit) : undefined,
				speakerInStream: chatStore.stream?.speakerCharacterId ?? null,
				roundProgress: messageStore.roundProgress,
				messages: options.messages
			});
			const behavior = behaviors.shift() ?? {};
			if (behavior.throwError) throw new Error(behavior.throwError);
			const content = behavior.content ?? `Answer ${calls.length}`;
			const finishReason = behavior.finishReason ?? 'stop';
			let landed: { messageId: string; spentSteeringIds: string[] } | null = null;
			if (options.commit && !(finishReason === 'cancelled' && !content.trim())) {
				if (behavior.beforeCommit) await behavior.beforeCommit();
				landed = serverDb.commitGeneratedTurn({
					...options.commit,
					content,
					thinking: null,
					model: 'scripted',
					provider: 'openrouter',
					tokensPrompt: 10,
					tokensCompletion: 5,
					finishReason,
					generationMs: 1,
					firstTokenMs: null,
					reasoningMs: null
				});
				behavior.afterCommit?.();
			}
			return {
				content,
				thinking: null,
				finishReason,
				usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
				model: 'scripted',
				provider: 'openrouter',
				committedMessageId: landed?.messageId ?? null,
				spentSteeringIds: landed?.spentSteeringIds ?? [],
				firstTokenMs: null,
				reasoningMs: null,
				reattached: behavior.reattached ?? false
			};
		}
	}
}));
mock.module('$lib/utils/live-macro-context', () => ({
	...realLiveMacro,
	buildLiveMacroContext: () => ({}) as never
}));

const { chatStore } = await import('./chat.svelte');
const { messageStore } = await import('./messages.svelte');
const { toastStore } = await import('./toast.svelte');
const { groupSpeakerPicker } = await import('./groupSpeakerPicker.svelte');

let clock = 1_700_000_000_000;

function character(name: string, extra: Record<string, unknown> = {}): string {
	const id = crypto.randomUUID();
	serverDb.insertLibraryEntry({
		id,
		type: 'character',
		identity: { name, tags: [] },
		data: { traits: { description: `${name} description`, firstMessage: `Hi, I am ${name}.` } },
		isFavorite: false,
		createdAt: (clock += 1000),
		updatedAt: clock,
		...extra
	});
	return id;
}

function version(entryId: string, name: string): string {
	const id = crypto.randomUUID();
	serverDb.insertCharacterVersion({
		id,
		entryId,
		name,
		data: { traits: {} },
		createdAt: (clock += 1000),
		updatedAt: clock
	});
	return id;
}

async function openChat(chatId: string): Promise<void> {
	chatStore.chats = [serverDb.getChat(chatId)];
	chatStore.activeChatId = chatId;
	chatStore.currentChatState = null;
	await chatStore.loadChatState(chatId);
}

async function makeGroup(
	names: string[] = ['Lila', 'Elara'],
	mode: 'rotate' | 'manual' = 'rotate'
): Promise<{ chatId: string; ids: string[] }> {
	const ids = names.map((name) => character(name));
	const chatId = crypto.randomUUID();
	serverDb.insertGroupChat(
		{
			id: chatId,
			title: 'Group',
			createdAt: (clock += 1000),
			updatedAt: clock,
			rootMessageId: null,
			activeLeafId: null,
			canonLeafId: null,
			settings: null,
			characterId: null,
			characterVersionId: null,
			isFavorite: false,
			featureState: null,
			groupMode: mode
		},
		ids
	);
	await openChat(chatId);
	return { chatId, ids };
}

const failures = (): string[] => toastStore.toasts.filter((t) => t.tone === 'error').map((t) => t.message);
const currentChat = () => serverDb.getChat(chatStore.activeChatId!) as any;
const messageById = (id: string) => serverDb.getMessage(id) as any;

function addSteeringNote(
	scope: 'global' | 'character' | 'version' | 'chat',
	scopeId: string | null,
	text: string,
	mode: 'once' | 'pinned' = 'once'
): string {
	const id = crypto.randomUUID();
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
		createdAt: (clock += 1000),
		updatedAt: clock
	});
	return id;
}

beforeEach(() => {
	behaviors = [];
	promptSteering = [];
	prompts = [];
	calls = [];
	reviewCalls = [];
	reviewCancelOn = 0;
	armedGates = new Set();
	reviewBeforeReturn = null;
	statusRunning = [];
	toastStore.toasts = [];
	chatStore.currentChatState = null;
	chatStore.activeChatId = null;
	messageStore.chooseSpeaker(null);
});

describe('group planning and send', () => {
	test('rotate send asks the planned speaker and stores the user turn once', async () => {
		const { chatId, ids } = await makeGroup();
		expect(messageStore.groupPlan).toEqual([ids[0]]);

		const committed: number[] = [];
		await messageStore.sendMessage('Who has the key?', undefined, () => committed.push(1));

		expect(committed).toEqual([1]);
		expect(prompts).toHaveLength(1);
		expect((prompts[0] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			ids[0]
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].commit?.speakerCharacterId).toBe(ids[0]);
		expect(calls[0].commit?.expectedGroupRev).toBe(0);
		expect(calls[0].speakerInStream).toBe(ids[0]);
		const messages = serverDb.getMessagesByChat(chatId) as any[];
		expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
		expect(messages[0].speakerCharacterId ?? null).toBeNull();
		expect(messages[1].speakerCharacterId).toBe(ids[0]);
		expect(messages[1].speakerName).toBe('Lila');
		expect(failures()).toEqual([]);
	});

	test('rotation follows the active path, not the last speaker stored elsewhere', async () => {
		const { chatId, ids } = await makeGroup();
		await messageStore.sendMessage('First');
		expect(messageStore.groupPlan).toEqual([ids[1]]);
		expect(currentChat().activeLeafId).toBeTruthy();
	});

	test('manual send without a selection stores the turn with no prompt and no model call', async () => {
		const { chatId } = await makeGroup(['Lila', 'Elara'], 'manual');
		expect(messageStore.groupPlan).toEqual([]);

		const committed: number[] = [];
		await messageStore.sendMessage('Just this line.', undefined, () => committed.push(1));

		expect(committed).toEqual([1]);
		expect(prompts).toHaveLength(0);
		expect(calls).toHaveLength(0);
		const messages = serverDb.getMessagesByChat(chatId) as any[];
		expect(messages).toHaveLength(1);
		expect(messages[0].role).toBe('user');
		expect(messages[0].content).toBe('Just this line.');
		expect(failures()).toEqual([]);
	});

	test('a cancelled review keeps choice, draft and attachments and writes nothing', async () => {
		const { chatId, ids } = await makeGroup();
		messageStore.chooseSpeaker('round');
		expect(messageStore.groupChoice).toBe('round');
		armedGates.add('send');
		reviewCancelOn = 1;

		const committed: number[] = [];
		await messageStore.sendMessage('Draft', [], () => committed.push(1));

		expect(committed).toEqual([]);
		expect(prompts).toHaveLength(1);
		expect(calls).toHaveLength(0);
		expect(serverDb.getMessagesByChat(chatId)).toHaveLength(0);
		expect(messageStore.groupChoice).toBe('round');
		expect(messageStore.groupPlan).toEqual([ids[0], ids[1]]);
	});

	test('a group conflict on append keeps the draft and changes nothing', async () => {
		const { chatId } = await makeGroup();
		const snap = currentChat();
		const committed: number[] = [];
		reviewCancelOn = 0;
		// Move the cast between the store read and the append: the optimistic guard refuses it.
		const originalAppend = serverDb.appendGroupMessage.bind(serverDb);
		serverDb.appendGroupMessage = (...args: unknown[]) => {
			serverDb.updateChatGroup(
				chatId,
				snap.groupRev,
				'rotate',
				snap.groupMembers.map((m: any) => ({
					characterId: m.characterId,
					characterVersionId: m.characterVersionId,
					muted: m.muted
				}))
			);
			return originalAppend(...args);
		};
		try {
			await messageStore.sendMessage('Lost?', undefined, () => committed.push(1));
		} finally {
			serverDb.appendGroupMessage = originalAppend;
		}
		expect(committed).toEqual([]);
		expect(serverDb.getMessagesByChat(chatId)).toHaveLength(0);
	});
});

describe('group round execution and stop', () => {
	test('a round writes one user turn and one answer per planned speaker in order', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara', 'Ivy']);
		messageStore.chooseSpeaker('round');
		expect(messageStore.groupPlan).toEqual(ids);

		await messageStore.sendMessage('Who has the key?');

		expect(prompts).toHaveLength(3);
		expect(
			prompts.map(
				(p) => (p as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId
			)
		).toEqual(ids);
		expect(reviewCalls).toHaveLength(3);
		expect(calls).toHaveLength(3);
		expect(calls.map((c) => c.commit?.speakerCharacterId)).toEqual(ids);
		expect(calls.map((c) => c.commit?.expectedGroupRev)).toEqual([0, 0, 0]);
		const messages = serverDb.getMessagesByChat(chatId) as any[];
		expect(messages.filter((m) => m.role === 'user')).toHaveLength(1);
		expect(messages.filter((m) => m.role === 'assistant').map((m) => m.speakerName)).toEqual([
			'Lila',
			'Elara',
			'Ivy'
		]);
		expect(messageStore.groupChoice).toBeNull();
		expect(messageStore.roundProgress).toBeNull();
	});

	test('roundProgress names the speaker and step during each answer', async () => {
		const { ids } = await makeGroup(['Lila', 'Elara']);
		messageStore.chooseSpeaker('round');
		behaviors = [{ content: 'First.' }, { content: 'Second.' }];

		await messageStore.sendMessage('Start');

		expect(calls).toHaveLength(2);
		expect(calls.map((c) => c.roundProgress)).toEqual(['Lila · 1/2', 'Elara · 2/2']);
		expect(messageStore.roundProgress).toBeNull();
		expect(ids).toHaveLength(2);
	});

	test('Stop after a partial first answer ends the round without a second call', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		messageStore.chooseSpeaker('round');
		behaviors = [{ content: 'Half an answer.', finishReason: 'cancelled' }];

		await messageStore.sendMessage('Go');

		expect(calls).toHaveLength(1);
		const messages = serverDb.getMessagesByChat(chatId) as any[];
		const answers = messages.filter((m) => m.role === 'assistant');
		expect(answers).toHaveLength(1);
		expect(answers[0].content).toBe('Half an answer.');
		expect(answers[0].speakerCharacterId).toBe(ids[0]);
		expect(messageStore.roundProgress).toBeNull();
	});

	test('Stop before the first token writes no answer and ends the round', async () => {
		const { chatId } = await makeGroup(['Lila', 'Elara']);
		messageStore.chooseSpeaker('round');
		behaviors = [{ content: '', finishReason: 'cancelled' }];

		await messageStore.sendMessage('Go');

		expect(calls).toHaveLength(1);
		const messages = serverDb.getMessagesByChat(chatId) as any[];
		expect(messages.filter((m) => m.role === 'assistant')).toHaveLength(0);
		expect(messages.filter((m) => m.role === 'user')).toHaveLength(1);
	});

	test('a changed group revision after the first answer stops the round', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		messageStore.chooseSpeaker('round');
		behaviors = [
			{
				content: 'First.',
				afterCommit: () => {
					const before = serverDb.getChat(chatId) as any;
					serverDb.updateChatGroup(
						chatId,
						before.groupRev,
						'rotate',
						before.groupMembers.map((m: any) => ({
							characterId: m.characterId,
							characterVersionId: m.characterVersionId,
							muted: m.characterId === ids[1]
						}))
					);
				}
			},
			{ content: 'Must not happen.' }
		];

		await messageStore.sendMessage('Go');

		expect(prompts).toHaveLength(1);
		expect(calls).toHaveLength(1);
		expect(serverDb.getMessagesByChat(chatId).filter((m: any) => m.role === 'assistant')).toHaveLength(1);
	});

	test('a cancelled review on the second answer keeps the first answer and stops', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		messageStore.chooseSpeaker('round');
		armedGates.add('send');
		reviewCancelOn = 2;

		await messageStore.sendMessage('Go');

		expect(prompts).toHaveLength(2);
		expect(calls).toHaveLength(1);
		const answers = (serverDb.getMessagesByChat(chatId) as any[]).filter((m) => m.role === 'assistant');
		expect(answers).toHaveLength(1);
		expect(answers[0].speakerCharacterId).toBe(ids[0]);
	});

	test('a provider failure on the second answer keeps the user turn and first answer and starts no third request', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara', 'Ivy']);
		messageStore.chooseSpeaker('round');
		behaviors = [
			{ content: 'First answer.' },
			{ throwError: 'provider exploded' },
			{ content: 'Must not happen.' }
		];

		await messageStore.sendMessage('Question.');

		expect(prompts).toHaveLength(2);
		expect(calls).toHaveLength(2);
		const messages = serverDb.getMessagesByChat(chatId) as any[];
		expect(messages.filter((m) => m.role === 'user')).toHaveLength(1);
		const answers = messages.filter((m) => m.role === 'assistant');
		expect(answers).toHaveLength(1);
		expect(answers[0].speakerCharacterId).toBe(ids[0]);
		expect(answers[0].content).toBe('First answer.');
		expect(failures().some((message) => message.includes('provider exploded'))).toBe(true);
		expect(messageStore.roundProgress).toBeNull();
	});
});

describe('reply now, manual inserts and opening', () => {
	test('replyNow asks one member even when muted and does not consume the next-send choice', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara'], 'manual');
		const chat = serverDb.getChat(chatId) as any;
		serverDb.updateChatGroup(
			chatId,
			chat.groupRev,
			'manual',
			chat.groupMembers.map((m: any) => ({
				characterId: m.characterId,
				characterVersionId: m.characterVersionId,
				muted: m.characterId === ids[1]
			}))
		);
		await openChat(chatId);
		await messageStore.sendMessage('I am waiting.');
		expect(calls).toHaveLength(0);

		messageStore.chooseSpeaker(ids[0]);
		await messageStore.replyNow(ids[1]);

		expect(calls).toHaveLength(1);
		expect(calls[0].commit?.speakerCharacterId).toBe(ids[1]);
		const answers = (serverDb.getMessagesByChat(chatId) as any[]).filter((m) => m.role === 'assistant');
		expect(answers).toHaveLength(1);
		expect(answers[0].speakerName).toBe('Elara');
		expect(messageStore.groupChoice).toBe(ids[0]);
		expect(messageStore.groupPlan).toEqual([ids[0]]);
		expect(failures()).toEqual([]);
	});

	test('replyNow refuses an empty chat without calling the model', async () => {
		await makeGroup();
		await messageStore.replyNow((serverDb.getChat(chatStore.activeChatId!) as any).groupMembers[0].characterId);
		expect(calls).toHaveLength(0);
		expect(toastStore.toasts.some((t) => t.message.includes('existing turn'))).toBe(true);
	});

	test('manual assistant insert asks for a speaker, stores it and calls no model', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara'], 'manual');
		messageStore.chooseSpeaker(ids[0]);
		await messageStore.insertDummyMessage('assistant', 'A hand-written line.');

		expect(calls).toHaveLength(0);
		const stored = serverDb.getMessagesByChat(chatId) as any[];
		expect(stored).toHaveLength(1);
		expect(stored[0].speakerCharacterId).toBe(ids[0]);
		expect(stored[0].speakerName).toBe('Lila');
	});

	test('opening scene uses an explicit speaker and commits it with the group revision', async () => {
		const { chatId, ids } = await makeGroup();
		messageStore.chooseSpeaker(ids[1]);

		await messageStore.generateOpeningScene('A storm at sea.');

		expect(prompts).toHaveLength(1);
		expect((prompts[0] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			ids[1]
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].commit?.speakerCharacterId).toBe(ids[1]);
		expect(calls[0].commit?.expectedGroupRev).toBe(0);
		expect(calls[0].speakerInStream).toBe(ids[1]);
		const stored = serverDb.getMessagesByChat(chatId) as any[];
		expect(stored).toHaveLength(1);
		expect(stored[0].speakerName).toBe('Elara');
		expect(messageStore.groupChoice).toBeNull();
	});

	test('opening scene without a speaker refuses before building a prompt', async () => {
		const { chatId } = await makeGroup();
		await messageStore.generateOpeningScene('A storm at sea.');
		expect(prompts).toHaveLength(0);
		expect(calls).toHaveLength(0);
		expect(serverDb.getMessagesByChat(chatId)).toHaveLength(0);
		expect(failures().some((m) => m.includes('Choose which character'))).toBe(true);
	});

	test('the shared speaker picker resolves an explicit member for manual Generate', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara'], 'manual');
		await messageStore.sendMessage('Your turn.');
		const detach = groupSpeakerPicker.attachHost();
		const pending = messageStore.retryMessageResponse(
			(serverDb.getMessagesByChat(chatId) as any[])[0].id,
			'branch'
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(groupSpeakerPicker.pending?.purpose).toBe('generate');
		groupSpeakerPicker.resolve(ids[1]);
		await pending;
		detach();
		expect(calls).toHaveLength(1);
		expect(calls[0].commit?.speakerCharacterId).toBe(ids[1]);
		expect((prompts[0] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			ids[1]
		);
	});

	test('manual Generate resolves its speaker before running and reuses it without a second picker', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara'], 'manual');
		await messageStore.sendMessage('Question.');
		const user = (serverDb.getMessagesByChat(chatId) as any[])[0];
		await openChat(chatId);
		const detach = groupSpeakerPicker.attachHost();
		try {
			const choosing = messageStore.chooseSpeakerForMessage(user.id);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(groupSpeakerPicker.pending?.purpose).toBe('generate');
			groupSpeakerPicker.resolve(ids[1]);
			expect(await choosing).toBe(ids[1]);

			await messageStore.retryMessageResponse(user.id, 'replace', undefined, {
				speakerCharacterId: ids[1]
			});

			expect(groupSpeakerPicker.pending).toBeNull();
			expect(calls).toHaveLength(1);
			expect(calls[0].commit?.speakerCharacterId).toBe(ids[1]);
		} finally {
			detach();
		}
	});

	test('last Replace on a user leaf with replies resolves Manual speaker before the exact count', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara'], 'manual');
		await messageStore.sendMessage('Question.');
		const user = (serverDb.getMessagesByChat(chatId) as any[])[0];
		await messageStore.replyNow(ids[0]);
		const oldReply = (serverDb.getMessagesByChat(chatId) as any[]).find(
			(m) => m.role === 'assistant'
		);
		// Make the user turn the active leaf while its reply still hangs below it.
		serverDb.updateChatActiveLeaf(chatId, user.id);
		await openChat(chatId);
		const detach = groupSpeakerPicker.attachHost();
		try {
			const planning = messageStore.prepareLastReplace();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(groupSpeakerPicker.pending?.purpose).toBe('generate');
			expect(calls).toHaveLength(1);
			expect(serverDb.getMessagesByChat(chatId)).toHaveLength(2);

			groupSpeakerPicker.resolve(ids[0]);
			const plan = await planning;
			expect(plan).not.toBeNull();
			expect(plan!.messageId).toBe(user.id);
			expect(plan!.speakerCharacterId).toBe(ids[0]);
			expect(plan!.count).toBe(1);
			expect(plan!.needsConfirm).toBe(true);
			expect(calls).toHaveLength(1);
			expect(serverDb.getMessage(oldReply.id)).not.toBeNull();

			expect(await messageStore.confirmLastReplace(plan!)).toBe(true);
			expect(calls).toHaveLength(2);
			expect(calls[1].commit?.speakerCharacterId).toBe(ids[0]);
			expect(serverDb.getMessage(oldReply.id)).toBeNull();
			const replies = (serverDb.getMessagesByChat(chatId) as any[]).filter(
				(m) => m.role === 'assistant'
			);
			expect(replies).toHaveLength(1);
			expect(replies[0].speakerCharacterId).toBe(ids[0]);
		} finally {
			detach();
		}
	});

	test('last Replace confirmation aborts when the active target changes', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const messages = serverDb.getMessagesByChat(chatId) as any[];
		const user = messages.find((m) => m.role === 'user');
		const reply = messages.find((m) => m.role === 'assistant');
		const plan = await messageStore.prepareLastReplace();
		expect(plan).not.toBeNull();
		expect(plan!.messageId).toBe(reply.id);
		expect(plan!.needsConfirm).toBe(true);

		const foreignId = crypto.randomUUID();
		serverDb.insertMessage({
			id: foreignId,
			chatId,
			parentId: user.id,
			role: 'assistant',
			content: 'Switched target.',
			createdAt: Date.now() + 10,
			siblingIndex: 1,
			speakerCharacterId: ids[1],
			speakerName: 'Elara'
		});
		serverDb.updateChatActiveLeaf(chatId, foreignId);
		await openChat(chatId);

		expect(await messageStore.confirmLastReplace(plan!)).toBe(false);
		expect(calls).toHaveLength(1);
		expect(serverDb.getMessage(reply.id)).not.toBeNull();
		expect(serverDb.getMessage(foreignId)).not.toBeNull();
		expect((serverDb.getChat(chatId) as any).activeLeafId).toBe(foreignId);
	});
});

describe('retry, rewrite, branch and continue keep the speaker', () => {
	test('retry uses the original speaker and the current group revision', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		expect(calls).toHaveLength(1);
		const originalReply = (serverDb.getMessagesByChat(chatId) as any[]).find(
			(m) => m.role === 'assistant'
		);
		expect(originalReply.speakerCharacterId).toBe(ids[0]);

		await messageStore.retryMessageResponse(originalReply.id, 'branch');

		expect(calls).toHaveLength(2);
		expect(calls[1].commit?.speakerCharacterId).toBe(ids[0]);
		expect((prompts[1] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			ids[0]
		);
		const replies = (serverDb.getMessagesByChat(chatId) as any[]).filter((m) => m.role === 'assistant');
		expect(replies).toHaveLength(2);
		expect(replies.every((m) => m.speakerCharacterId === ids[0])).toBe(true);
	});

	test('rewrite uses the original speaker and the note', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const originalReply = (serverDb.getMessagesByChat(chatId) as any[]).find(
			(m) => m.role === 'assistant'
		);
		await messageStore.retryMessageResponse(originalReply.id, 'branch', 'Make it rain.');

		expect(prompts[1].rewrite?.note).toBe('Make it rain.');
		expect((prompts[1] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			ids[0]
		);
		expect(calls[1].commit?.speakerCharacterId).toBe(ids[0]);
	});

	test('a group reply from another figure is a branch, not a replace, on user Generate', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara'], 'manual');
		await messageStore.sendMessage('Question.');
		const user = (serverDb.getMessagesByChat(chatId) as any[])[0];
		// First figure via Reply now
		await messageStore.replyNow(ids[0]);
		// Generate with a different figure as explicit choice -> a sibling, old reply stays.
		await openChat(chatId);
		messageStore.chooseSpeaker(ids[1]);
		await messageStore.retryMessageResponse(user.id, 'replace');

		const replies = (serverDb.getMessagesByChat(chatId) as any[]).filter((m) => m.role === 'assistant');
		expect(replies).toHaveLength(2);
		expect(new Set(replies.map((m) => m.speakerCharacterId))).toEqual(new Set([ids[0], ids[1]]));
	});

	test('retry restores the original speaker only after explicit consent', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const reply = (serverDb.getMessagesByChat(chatId) as any[]).find(
			(m) => m.role === 'assistant'
		);
		const before = serverDb.getChat(chatId) as any;
		serverDb.updateChatGroup(
			chatId,
			before.groupRev,
			before.groupMode,
			before.groupMembers
				.filter((m: any) => m.characterId !== ids[0])
				.map((m: any) => ({
					characterId: m.characterId,
					characterVersionId: m.characterVersionId,
					muted: m.muted
				}))
		);
		await openChat(chatId);
		const detach = groupSpeakerPicker.attachHost();
		try {
			const pending = messageStore.regenerateLastResponse('replace');
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(groupSpeakerPicker.readdPending?.characterId).toBe(ids[0]);
			expect(calls).toHaveLength(1);
			expect(
				(serverDb.getChat(chatId) as any).groupMembers.map((m: any) => m.characterId)
			).not.toContain(ids[0]);

			groupSpeakerPicker.resolveReadd(true);
			await pending;

			expect(calls).toHaveLength(2);
			expect(calls[1].commit?.speakerCharacterId).toBe(ids[0]);
			const after = serverDb.getChat(chatId) as any;
			expect(after.groupMembers.map((m: any) => m.characterId)).toContain(ids[0]);
			expect(serverDb.getMessage(reply.id)).toBeNull();
			expect(failures()).toEqual([]);
		} finally {
			detach();
		}
	});

	test('continue restores the original speaker only after explicit consent', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const reply = (serverDb.getMessagesByChat(chatId) as any[]).find(
			(m) => m.role === 'assistant'
		);
		const before = serverDb.getChat(chatId) as any;
		serverDb.updateChatGroup(
			chatId,
			before.groupRev,
			before.groupMode,
			before.groupMembers
				.filter((m: any) => m.characterId !== ids[0])
				.map((m: any) => ({
					characterId: m.characterId,
					characterVersionId: m.characterVersionId,
					muted: m.muted
				}))
		);
		await openChat(chatId);
		behaviors = [{ content: ' and more.', finishReason: 'stop' }];
		const detach = groupSpeakerPicker.attachHost();
		try {
			const pending = messageStore.continueMessage();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(groupSpeakerPicker.readdPending?.characterId).toBe(ids[0]);
			expect(calls).toHaveLength(1);
			groupSpeakerPicker.resolveReadd(true);
			await pending;

			expect(calls).toHaveLength(2);
			expect(calls[1].source).toBe('continue');
			expect(calls[1].speakerInStream).toBe(ids[0]);
			const after = serverDb.getChat(chatId) as any;
			expect(after.groupMembers.map((m: any) => m.characterId)).toContain(ids[0]);
			expect(messageById(reply.id).content).toContain('and more.');
			expect(failures()).toEqual([]);
		} finally {
			detach();
		}
	});

	test('declining the consent leaves group, history and model calls untouched', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const reply = (serverDb.getMessagesByChat(chatId) as any[]).find(
			(m) => m.role === 'assistant'
		);
		const before = serverDb.getChat(chatId) as any;
		serverDb.updateChatGroup(
			chatId,
			before.groupRev,
			before.groupMode,
			before.groupMembers
				.filter((m: any) => m.characterId !== ids[0])
				.map((m: any) => ({
					characterId: m.characterId,
					characterVersionId: m.characterVersionId,
					muted: m.muted
				}))
		);
		await openChat(chatId);
		const snapshot = () =>
			(serverDb.getMessagesByChat(chatId) as any[]).map((m) => ({
				id: m.id,
				role: m.role,
				content: m.content,
				speakerCharacterId: m.speakerCharacterId
			}));
		const historyBefore = snapshot();
		const detach = groupSpeakerPicker.attachHost();
		try {
			for (const action of [
				() => messageStore.regenerateLastResponse('replace'),
				() => messageStore.continueMessage()
			]) {
				const pending = action();
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(groupSpeakerPicker.readdPending?.characterId).toBe(ids[0]);
				groupSpeakerPicker.resolveReadd(false);
				await pending;

				expect(calls).toHaveLength(1);
				expect((serverDb.getChat(chatId) as any).groupMembers.map((m: any) => m.characterId)).toEqual([
					ids[1]
				]);
				expect(snapshot()).toEqual(historyBefore);
				expect(failures()).toEqual([]);
			}
			expect(messageById(reply.id)).not.toBeNull();
		} finally {
			detach();
		}
	});

	test('continue streams into the same row and keeps its speaker', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const reply = (serverDb.getMessagesByChat(chatId) as any[]).find((m) => m.role === 'assistant');
		behaviors = [{ content: ' and more.', finishReason: 'stop' }];

		await messageStore.continueMessage();

		expect(calls).toHaveLength(2);
		expect(calls[1].source).toBe('continue');
		expect(calls[1].speakerInStream).toBe(ids[0]);
		expect((prompts[1] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			ids[0]
		);
		const updated = messageById(reply.id);
		expect(updated.speakerCharacterId).toBe(ids[0]);
		expect(updated.speakerName).toBe('Lila');
		expect(updated.content).toContain('and more.');
	});

	test('branching a group reply keeps its speaker attribution', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const reply = (serverDb.getMessagesByChat(chatId) as any[]).find((m) => m.role === 'assistant');

		await messageStore.editMessage(reply.id, 'Edited branch', 'create_branch');

		const replies = (serverDb.getMessagesByChat(chatId) as any[]).filter((m) => m.role === 'assistant');
		expect(replies).toHaveLength(2);
		expect(replies.every((m) => m.speakerCharacterId === ids[0] && m.speakerName === 'Lila')).toBe(true);
	});

	test('group retry keeps a foreign branch switched during review and does not replace it', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const messages = serverDb.getMessagesByChat(chatId) as any[];
		const user = messages.find((m) => m.role === 'user');
		const reply = messages.find((m) => m.role === 'assistant');
		const foreignId = crypto.randomUUID();
		serverDb.insertMessage({
			id: foreignId,
			chatId,
			parentId: user.id,
			role: 'assistant',
			content: 'Foreign branch answer.',
			createdAt: Date.now() + 10,
			siblingIndex: 1,
			speakerCharacterId: ids[1],
			speakerName: 'Elara'
		});
		reviewBeforeReturn = () => serverDb.updateChatActiveLeaf(chatId, foreignId);

		await messageStore.retryMessageResponse(reply.id, 'replace');

		expect(calls).toHaveLength(2);
		expect(serverDb.getMessage(reply.id)).not.toBeNull();
		expect((serverDb.getChat(chatId) as any).activeLeafId).toBe(foreignId);
		const children = (serverDb.getMessagesByChat(chatId) as any[]).filter(
			(m) => m.role === 'assistant' && m.parentId === user.id
		);
		expect(children).toHaveLength(3);
	});

	test('group retry replace keeps the old reply on a stopped partial answer', async () => {
		const { chatId } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const reply = (serverDb.getMessagesByChat(chatId) as any[]).find((m) => m.role === 'assistant');
		behaviors = [{ content: 'Half an answer.', finishReason: 'cancelled' }];

		await messageStore.retryMessageResponse(reply.id, 'replace');

		expect(serverDb.getMessage(reply.id)).not.toBeNull();
		const replies = (serverDb.getMessagesByChat(chatId) as any[]).filter((m) => m.role === 'assistant');
		expect(replies).toHaveLength(2);
		expect(replies.some((m) => m.content === 'Half an answer.')).toBe(true);
	});

	test('group retry replace keeps the old reply when the provider fails', async () => {
		const { chatId } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const reply = (serverDb.getMessagesByChat(chatId) as any[]).find((m) => m.role === 'assistant');
		const leafBefore = (serverDb.getChat(chatId) as any).activeLeafId;
		behaviors = [{ throwError: 'provider exploded' }];

		await messageStore.retryMessageResponse(reply.id, 'replace');

		expect(calls).toHaveLength(2);
		expect(serverDb.getMessage(reply.id)).not.toBeNull();
		expect((serverDb.getChat(chatId) as any).activeLeafId).toBe(leafBefore);
		expect(failures().length).toBeGreaterThan(0);
	});

	test('group retry does not replace when the branch moved before its commit', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		await messageStore.sendMessage('Hello');
		const messages = serverDb.getMessagesByChat(chatId) as any[];
		const user = messages.find((m) => m.role === 'user');
		const reply = messages.find((m) => m.role === 'assistant');
		const foreignId = crypto.randomUUID();
		serverDb.insertMessage({
			id: foreignId,
			chatId,
			parentId: user.id,
			role: 'assistant',
			content: 'Foreign during generation.',
			createdAt: Date.now() + 20,
			siblingIndex: 2,
			speakerCharacterId: ids[1],
			speakerName: 'Elara'
		});
		behaviors = [
			{
				content: 'Generated sibling.',
				beforeCommit: () => serverDb.updateChatActiveLeaf(chatId, foreignId)
			}
		];

		await messageStore.retryMessageResponse(reply.id, 'replace');

		expect(serverDb.getMessage(reply.id)).not.toBeNull();
		expect((serverDb.getChat(chatId) as any).activeLeafId).toBe(foreignId);
		const children = (serverDb.getMessagesByChat(chatId) as any[]).filter(
			(m) => m.role === 'assistant' && m.parentId === user.id
		);
		expect(children).toHaveLength(3);
	});

	test('group Generate replace on a user turn keeps old replies on stop and stale branches', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara'], 'manual');
		await messageStore.sendMessage('Question.');
		const user = (serverDb.getMessagesByChat(chatId) as any[])[0];
		await messageStore.replyNow(ids[0]);
		const oldReply = (serverDb.getMessagesByChat(chatId) as any[]).find(
			(m) => m.role === 'assistant'
		);
		await openChat(chatId);
		behaviors = [{ content: 'Partial alt.', finishReason: 'cancelled' }];
		messageStore.chooseSpeaker(ids[1]);

		await messageStore.retryMessageResponse(user.id, 'replace');

		expect(serverDb.getMessage(oldReply.id)).not.toBeNull();
		expect(
			(serverDb.getMessagesByChat(chatId) as any[]).filter((m) => m.role === 'assistant')
		).toHaveLength(2);
	});
});

describe('reattach after reload shows the server-status speaker', () => {
	test('liveElsewhere carries the group speaker from llm-status', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		statusRunning = [
			{
				chatId,
				requestId: 'running-1',
				runningMs: 1200,
				speakerCharacterId: ids[1],
				speakerName: 'Elara'
			}
		];

		await chatStore.loadChatState(chatId);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(chatStore.liveElsewhere?.speakerCharacterId).toBe(ids[1]);
		expect(chatStore.liveElsewhere?.speakerName).toBe('Elara');

		// Let the recheck clear its interval so no timer outlives the test.
		statusRunning = [];
		await chatStore.loadChatState(chatId);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(chatStore.liveElsewhere).toBeNull();
	});
});

describe('steering spend follows stored answers', () => {
	test('a stopped-before-token round answer spends no one-shot steering; a stored one does', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		const noteId = crypto.randomUUID();
		serverDb.insertSteeringNote({
			id: noteId,
			scope: 'chat',
			scopeId: chatId,
			title: 'Once',
			text: 'Be brief.',
			enabled: true,
			mode: 'once',
			depth: null,
			role: null,
			createdAt: (clock += 1000),
			updatedAt: clock
		});
		messageStore.chooseSpeaker('round');
		// First prompt resolves the note, but the stop before any token stores nothing.
		promptSteering = [[{ id: noteId, text: 'Be brief.' }], []];
		behaviors = [{ content: '', finishReason: 'cancelled' }];

		await messageStore.sendMessage('Go');

		expect(serverDb.getAllSteeringNotes().some((n: any) => n.id === noteId)).toBe(true);

		// A stored answer spends what its prompt resolved.
		behaviors = [{ content: 'Stored.', finishReason: 'stop' }];
		promptSteering = [[{ id: noteId, text: 'Be brief.' }]];
		await messageStore.sendMessage('Again');

		expect(calls).toHaveLength(2);
		expect(calls[1].commit?.speakerCharacterId).toBe(ids[0]);
		expect(serverDb.getAllSteeringNotes().some((n: any) => n.id === noteId)).toBe(false);
	});

	test('manual send-only spends nothing; A reply now cannot see or spend B once note; muted B spends only on a stored answer', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara'], 'manual');
		const [aId, bId] = ids;
		const chat = serverDb.getChat(chatId) as any;
		serverDb.updateChatGroup(
			chatId,
			chat.groupRev,
			'manual',
			chat.groupMembers.map((member: any) => ({
				characterId: member.characterId,
				characterVersionId: member.characterVersionId,
				muted: member.characterId === bId
			}))
		);
		await openChat(chatId);
		const noteId = addSteeringNote('character', bId, 'B ONCE GUIDANCE');
		const noteExists = () =>
			serverDb.getAllSteeringNotes().some((note: any) => note.id === noteId);

		await messageStore.sendMessage('Waiting.');
		expect(prompts).toHaveLength(0);
		expect(calls).toHaveLength(0);
		expect(noteExists()).toBe(true);

		promptSteering = [[]];
		behaviors = [{ content: 'A answer.' }];
		await messageStore.replyNow(aId);
		expect(prompts).toHaveLength(1);
		expect((prompts[0] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			aId
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].commit?.speakerCharacterId).toBe(aId);
		expect(calls[0].commit?.spendSteeringIds).toEqual([]);
		expect(noteExists()).toBe(true);

		promptSteering = [[{ id: noteId, text: 'B ONCE GUIDANCE' }]];
		behaviors = [{ content: '', finishReason: 'cancelled' }];
		await messageStore.replyNow(bId);
		expect(prompts).toHaveLength(2);
		expect((prompts[1] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			bId
		);
		expect(calls).toHaveLength(2);
		expect(noteExists()).toBe(true);

		promptSteering = [[{ id: noteId, text: 'B ONCE GUIDANCE' }]];
		behaviors = [{ throwError: 'provider exploded' }];
		await messageStore.replyNow(bId);
		expect(prompts).toHaveLength(3);
		expect((prompts[2] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			bId
		);
		expect(calls).toHaveLength(3);
		expect(noteExists()).toBe(true);

		promptSteering = [[{ id: noteId, text: 'B ONCE GUIDANCE' }]];
		behaviors = [{ content: 'B answer.' }];
		await messageStore.replyNow(bId);
		expect(prompts).toHaveLength(4);
		expect((prompts[3] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			bId
		);
		expect(calls).toHaveLength(4);
		expect(calls[3].commit?.speakerCharacterId).toBe(bId);
		expect(calls[3].commit?.spendSteeringIds).toEqual([noteId]);
		expect(noteExists()).toBe(false);
	});

	test('a group round gives B once note only to B prompt and spends it with B answer', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		const [aId, bId] = ids;
		const noteId = addSteeringNote('character', bId, 'B ROUND ONCE');

		messageStore.chooseSpeaker('round');
		promptSteering = [[], [{ id: noteId, text: 'B ROUND ONCE' }]];
		behaviors = [{ content: 'A round answer.' }, { content: 'B round answer.' }];
		await messageStore.sendMessage('Go.');

		expect(prompts).toHaveLength(2);
		expect((prompts[0] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			aId
		);
		expect((prompts[1] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			bId
		);
		expect(calls).toHaveLength(2);
		expect(calls[0].commit?.speakerCharacterId).toBe(aId);
		expect(calls[0].commit?.spendSteeringIds).toEqual([]);
		expect(calls[1].commit?.speakerCharacterId).toBe(bId);
		expect(calls[1].commit?.spendSteeringIds).toEqual([noteId]);
		expect(serverDb.getAllSteeringNotes().some((note: any) => note.id === noteId)).toBe(false);
	});

	test('a round skips muted B, so B once note stays armed', async () => {
		const { chatId, ids } = await makeGroup(['Lila', 'Elara']);
		const [aId, bId] = ids;
		const chat = serverDb.getChat(chatId) as any;
		serverDb.updateChatGroup(
			chatId,
			chat.groupRev,
			'rotate',
			chat.groupMembers.map((member: any) => ({
				characterId: member.characterId,
				characterVersionId: member.characterVersionId,
				muted: member.characterId === bId
			}))
		);
		await openChat(chatId);
		const noteId = addSteeringNote('character', bId, 'B MUTED ROUND ONCE');

		messageStore.chooseSpeaker('round');
		promptSteering = [[]];
		behaviors = [{ content: 'A only.' }];
		await messageStore.sendMessage('Go.');

		expect(prompts).toHaveLength(1);
		expect((prompts[0] as PromptBuildContext & { speakerCharacterId?: string }).speakerCharacterId).toBe(
			aId
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].commit?.speakerCharacterId).toBe(aId);
		expect(calls[0].commit?.spendSteeringIds).toEqual([]);
		expect(serverDb.getAllSteeringNotes().some((note: any) => note.id === noteId)).toBe(true);
	});
});
