/**
 * Display-side `{{char}}` / `{{user}}` expansion for chat surfaces.
 *
 * Mirrors the prompt-side group rules without assembling a prompt: assistant turns use
 * their own recorded speaker label, user turns in a group use the group title, and single
 * chats keep the bound character. Surfaces here only have names, so the macro context is
 * built from the chat row and the resolved labels.
 */
import type { Chat, Message } from '$lib/types/chat';
import {
	expandMessageSelfRefs,
	selfRefCharNameForMessage,
	type MacroContext
} from '$lib/macros';
import { groupMemberById, isGroupChat, orderedGroupMembers } from './group-plan';

export interface DisplayMacroInput {
	chat: Chat | null | undefined;
	personaName?: string | null;
	characterName?: string | null;
	speakerCharacterId?: string | null;
	speakerName?: string | null;
}

export function buildDisplayMacroContext(input: DisplayMacroInput): MacroContext {
	const { chat } = input;
	const personaName = input.personaName?.trim() || 'You';
	const emptyTraits = { personality: '', description: '', background: '' };
	if (!chat || !isGroupChat(chat)) {
		const charName = input.characterName?.trim() || 'Character';
		return {
			resolvedPersona: { name: personaName, traits: emptyTraits },
			resolvedCharacters: [{ name: charName, traits: emptyTraits }]
		};
	}
	const member = groupMemberById(chat, input.speakerCharacterId ?? null);
	const speakerName = input.speakerName?.trim() || member?.label?.trim() || '';
	return {
		resolvedPersona: { name: personaName, traits: emptyTraits },
		resolvedCharacters: speakerName ? [{ name: speakerName, traits: emptyTraits }] : [],
		groupNames: orderedGroupMembers(chat).map((m) => m.label),
		speakerName: speakerName || undefined,
		groupTitle: chat.title
	};
}

export function expandDisplayMessage(
	text: string,
	message: Pick<Message, 'role' | 'speakerName'>,
	context: MacroContext
): string {
	return expandMessageSelfRefs(text, message as Message, context);
}

export function displayMessageCharName(
	message: Pick<Message, 'role' | 'speakerName'>,
	context: MacroContext
): string {
	return selfRefCharNameForMessage(message, context);
}
