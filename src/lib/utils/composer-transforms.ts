/**
 * Pure message shaping for the composer transforms (Spellcheck, Impersonate): what goes on
 * the wire once the template is filled. Split out of composerTransformService so bun test
 * can reach it (the service reads stores; architecture/testing.md's pure-core pattern).
 * The service resolves the template, the live names and the connection's post-processing;
 * this module owns the shape. Covered by composer-transforms.test.ts.
 */

import type { LLMMessage, PromptPostProcessingMode } from '$lib/types/llm';
import type { Message } from '$lib/types/chat';
import type { CharacterTraits } from '$lib/types/library';
import {
	expandSelfRefs,
	isGroupPromptContext,
	selfRefCharNameForMessage,
	type MacroContext
} from '$lib/macros';
import { applyPostProcessing } from './prompt-assembly';

export interface TransformShapeInput {
	kind: 'spellcheck' | 'impersonate';
	/** The engine template with every macro and flow key already substituted. */
	filled: string;
	chatMessages: Message[];
	/** Live names for self-ref expansion, same fallbacks as prompt-assembly.toInjectedMessage. */
	charName: string;
	userName: string;
	/** Group chats only: the cast labels + title, so history keeps who spoke and user turns
	 *  expand `{{char}}` to the group title. Absent on single-character chats. */
	groupNames?: string[];
	groupTitle?: string;
	/** The engine connection's own reshaping, the same one assembly applies for the story
	 *  prompt: Impersonate is the one engine sending a multi-turn history, so a connection
	 *  declared strict or single-user must get the shape it declared. */
	postProcessing: { mode: PromptPostProcessingMode; placeholder?: string };
}

export function shapeComposerTransform(input: TransformShapeInput): LLMMessage[] {
	const { kind, filled, chatMessages, charName, userName, postProcessing, groupNames, groupTitle } = input;
	const postProcess = (messages: LLMMessage[]) =>
		applyPostProcessing(messages, postProcessing.mode, postProcessing.placeholder);

	if (kind === 'spellcheck') {
		// The template embeds the draft and needs no story context: a single user turn
		// is the shape every provider accepts.
		return postProcess([{ role: 'user', content: filled }]);
	}

	// Impersonate: history rides with the ROLES SWAPPED so the chat template itself seats
	// the model as the user; unswapped, the whole context conditions the assistant seat as
	// {{char}} and small models write the character no matter what an instruction asks.
	// Self-refs and group speaker prefixes follow prompt-assembly.toInjectedMessage, and
	// the filled template closes the prompt as the final user turn so the task and draft
	// sit where generation begins instead of decaying with chat length. No group speaker
	// instruction belongs here: the reader is writing their own turn, not a cast reply.
	const groupContext: MacroContext = {
		resolvedPersona: { name: userName, traits: {} as CharacterTraits },
		resolvedCharacters: [],
		groupNames,
		groupTitle
	};
	const grouped = isGroupPromptContext(groupContext);
	const history: LLMMessage[] = chatMessages
		.filter((m) => m.role === 'user' || m.role === 'assistant')
		.map((m) => {
			const rowCharName = grouped ? selfRefCharNameForMessage(m, groupContext) : charName;
			let content = expandSelfRefs(m.content, rowCharName, userName);
			if (grouped) {
				const speaker = m.role === 'user' ? userName : rowCharName;
				content = content ? `${speaker}: ${content}` : `${speaker}:`;
			}
			return {
				role: m.role === 'user' ? ('assistant' as const) : ('user' as const),
				content
			};
		});

	return postProcess([...history, { role: 'user', content: filled }]);
}
