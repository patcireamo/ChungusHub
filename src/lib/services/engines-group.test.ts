import { describe, test, expect, mock, afterAll } from 'bun:test';
import type { MacroContext } from '$lib/macros';

const identity = <T>(value?: T): T | undefined => value;
(globalThis as unknown as { $state: unknown }).$state = Object.assign(identity, { raw: identity });
(globalThis as unknown as { $derived: unknown }).$derived = Object.assign(identity, {
	by: <T>(fn: () => T): T => fn()
});

const realFeature = { ...(await import('$lib/stores/featurePrompts.svelte')) };
const realHold = { ...(await import('$lib/stores/promptHold.svelte')) };
const realProvider = { ...(await import('$lib/services/llm/provider')) };
const realLive = { ...(await import('$lib/utils/live-macro-context')) };

afterAll(() => {
	mock.module('$lib/stores/featurePrompts.svelte', () => realFeature);
	mock.module('$lib/stores/promptHold.svelte', () => realHold);
	mock.module('$lib/services/llm/provider', () => realProvider);
	mock.module('$lib/utils/live-macro-context', () => realLive);
});

const prompts: Record<string, string> = {
	impersonate: 'You are {{user}}. Never write {{char}} words. Draft: {{draft}}',
	spellcheck: 'Check {{user}} draft: {{draft}}',
	sprites: '{{char}}: {{chatHistoryLast3}} Choose one: {{labels}}'
};
let liveContext: MacroContext = {};
const liveOpts: Record<string, unknown>[] = [];

mock.module('$lib/stores/featurePrompts.svelte', () => ({
	...realFeature,
	featurePromptsStore: {
		promptFor: (key: string) => prompts[key] ?? '',
		get impersonateEnabled() {
			return true;
		},
		get spellcheckEnabled() {
			return true;
		},
		get spritesEnabled() {
			return true;
		}
	}
}));
mock.module('$lib/stores/promptHold.svelte', () => ({
	...realHold,
	promptHoldStore: { review: async (_gate: string, messages: unknown) => messages }
}));
mock.module('$lib/services/llm/provider', () => ({
	...realProvider,
	llmService: {
		getPromptPostProcessing: () => 'none',
		getPromptPlaceholder: () => '',
		complete: async () => ({ content: '{"sprite":"neutral"}', finishReason: 'stop' })
	}
}));
mock.module('$lib/utils/live-macro-context', () => ({
	...realLive,
	buildLiveMacroContext: (opts: Record<string, unknown>) => {
		liveOpts.push(opts);
		return { ...liveContext, chatMessages: opts.chatMessages ?? liveContext.chatMessages };
	}
}));

const { buildComposerTransformPrompt } = await import('./composerTransformService');
const { buildSpritePrompt } = await import('./spriteService');

const userMsg = {
	id: 'u1',
	chatId: 'c',
	parentId: null,
	role: 'user',
	content: 'I hold {{char}} gaze.',
	personaId: 'p',
	createdAt: 1,
	siblingIndex: 0
} as any;
const lilaMsg = {
	id: 'a1',
	chatId: 'c',
	parentId: 'u1',
	role: 'assistant',
	content: 'Lila eyes {{user}}.',
	speakerCharacterId: 'lila',
	speakerName: 'Lila',
	createdAt: 2,
	siblingIndex: 0
} as any;

describe('composer transforms in a group', () => {
	test('Impersonate has no group speaker instruction and expands {{char}} to the group title', () => {
		liveOpts.length = 0;
		liveContext = {
			resolvedPersona: { name: 'Tom', traits: {} as any },
			resolvedCharacters: [],
			groupNames: ['Lila', 'Elara'],
			groupTitle: 'Key Hunt'
		};
		const out = buildComposerTransformPrompt({
			kind: 'impersonate',
			draft: 'I step forward.',
			chatMessages: [userMsg, lilaMsg],
			perspective: 'first'
		});
		expect(liveOpts[0]?.speakerCharacterId).toBeUndefined();
		expect(out.map((m) => m.role)).toEqual(['assistant', 'user', 'user']);
		expect(out[0].content).toBe('Tom: I hold Key Hunt gaze.');
		expect(out[1].content).toBe('Lila: Lila eyes Tom.');
		expect(out[2].content).toContain('You are Tom. Never write Key Hunt words. Draft: I step forward.');
		expect(out.map((m) => m.content).join('\n')).not.toContain('Reply only as');
	});

	test('Spellcheck stays a single user turn with the persona in a group', () => {
		liveContext = {
			resolvedPersona: { name: 'Tom', traits: {} as any },
			resolvedCharacters: [],
			groupNames: ['Lila', 'Elara'],
			groupTitle: 'Key Hunt'
		};
		const out = buildComposerTransformPrompt({
			kind: 'spellcheck',
			draft: 'I step forward.',
			chatMessages: [userMsg, lilaMsg]
		});
		expect(out).toEqual([{ role: 'user', content: 'Check Tom draft: I step forward.' }]);
		expect(out.map((m) => m.content).join('\n')).not.toContain('Reply only as');
	});
});

describe('Sprites prompt for the replying group member', () => {
	test('passes the speaker so {{char}} is that member and history keeps speaker names', () => {
		liveOpts.length = 0;
		liveContext = {
			resolvedPersona: { name: 'Tom', traits: {} as any },
			resolvedCharacters: [{ name: 'Elara', traits: {} as any }],
			groupNames: ['Lila', 'Elara'],
			speakerName: 'Elara',
			groupTitle: 'Key Hunt'
		};
		const out = buildSpritePrompt({
			labels: ['neutral', 'joy'],
			messages: [userMsg, lilaMsg],
			speakerCharacterId: 'elara'
		});
		expect(liveOpts[0]?.speakerCharacterId).toBe('elara');
		expect(out).toHaveLength(1);
		const content = out[0].content;
		expect(content).toContain('Elara: Tom: I hold Key Hunt gaze.');
		expect(content).toContain('Lila: Lila eyes Tom.');
		expect(content).toContain('neutral');
	});
});
