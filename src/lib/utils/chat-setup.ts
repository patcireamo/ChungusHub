/**
 * What a chat is running on: the persona it plays as, the preset its prompt is built from,
 * the connection that prompt is priced, shaped and sent in, and the lorebooks it attached.
 *
 * Every surface that assembles or renders this story asks here, so one chat has one answer.
 * The rule is the whole design and it is one line: the chat's own claim when the thing it
 * names still exists, otherwise the app's. No layer between the two, and no third state.
 * The lorebooks are the one entry here that does not replace anything: they are a layer the
 * link resolver adds on top of what the cards and the shelf already bring, plus the one that
 * takes away, which is how a story leaves out a book nothing else in this app can exempt it from.
 *
 * The chat is handed in rather than reached for: the generation path imports this module, and
 * a reach into `chatStore` would close the import cycle documented in live-macro-context.ts.
 */

import type { Chat } from '$lib/types/chat';
import { normalizeChatFeatureState } from '$lib/types/chat';
import type { PromptPreset } from '$lib/types/database';
import type { LibraryEntry } from '$lib/types/library';
import type { CallTarget, PromptPostProcessingMode } from '$lib/types/llm';
import type { PromptCharacter } from '$lib/macros';
import { characterLibraryStore } from '$lib/stores/characterLibrary.svelte';
import { connectionStore } from '$lib/stores/connections.svelte';
import { personaStore } from '$lib/stores/persona.svelte';
import { presetService } from '$lib/services/presets.svelte';
import { llmService } from '$lib/services/llm/provider';
import { GROUP_DEFAULT_PRESET_ID } from '$lib/config/preset-defaults';
import { isGroupChat } from './group-plan';

export { GROUP_DEFAULT_PRESET_ID };

export interface PromptTarget {
	/** The call this prompt rides. Every surface that names the model names this one's, so
	 *  the review dialog and the meter can never label a request the send did not make. */
	target: CallTarget;
	model: string;
	postProcessing: { mode: PromptPostProcessingMode; placeholder: string };
	contextBudget: number;
}

/** The connection id a chat claimed, before any liveness check. Read beside
 *  `chatConnectionId` wherever "follows the app" has to be told from "gone". */
export function chatConnectionClaim(chat: Chat | null): string | null {
	return chat ? normalizeChatFeatureState(chat.featureState).connection : null;
}

/**
 * The connection a chat claimed for itself, or null when it follows the app.
 *
 * A claim naming a connection that has since been deleted reads as no claim: the story keeps
 * sending on the app's connection instead of failing, and the chip says the claim is gone.
 * Sweeping the stored id instead would throw away a pin the user could still want back by
 * restoring the connection.
 */
export function chatConnectionId(chat: Chat | null): string | null {
	const claimed = chatConnectionClaim(chat);
	return claimed && connectionStore.get(claimed) ? claimed : null;
}

/**
 * Resolve the connection terms a chat's prompt is assembled in.
 *
 * `base` is the routing point the caller would ride without a chat in hand: the story send
 * and every meter beside it pass `primary`, while an engine passes its own target so its
 * assigned connection applies to assembly exactly as it does to the call. **Only `primary`
 * can be claimed by a chat**: the assistant and every engine stay app-wide, which is what
 * keeps the Connections page honest about the rows it does own.
 */
export function resolvePromptTarget(chat: Chat | null, base: CallTarget = 'primary'): PromptTarget {
	const claimed = base === 'primary' ? chatConnectionId(chat) : null;
	const target: CallTarget = claimed ? { connection: claimed } : base;
	return {
		target,
		model: llmService.modelFor(target),
		postProcessing: {
			mode: llmService.getPromptPostProcessing(target),
			placeholder: llmService.getPromptPlaceholder(target)
		},
		contextBudget: llmService.getPromptTokenBudget(target)
	};
}

/** The persona id a chat claimed, before any liveness check. The chip reads this beside
 *  the resolved one to tell "follows the app" from "the persona it named is gone". */
export function chatPersonaClaim(chat: Chat | null): string | null {
	return chat ? normalizeChatFeatureState(chat.featureState).persona : null;
}

/** The preset id a chat claimed, before any liveness check. Read beside `chatPresetId`
 *  wherever the difference between "follows the app" and "gone" has to be said. */
export function chatPresetClaim(chat: Chat | null): string | null {
	return chat ? normalizeChatFeatureState(chat.featureState).preset : null;
}

/**
 * The lorebooks a chat attached for itself, empty when it attached none.
 *
 * The one claim with no resolved twin beside it, because it replaces nothing: it is handed to
 * `resolveLorebookLinks` as a layer on top of the globals and the cards, and that resolver is
 * what drops an id whose book is gone (architecture/lorebook.md coupling 1).
 */
export function chatLorebookClaim(chat: Chat | null): string[] {
	return chat ? normalizeChatFeatureState(chat.featureState).lorebooks : [];
}

/**
 * The lorebooks this story leaves out, the other half of the claim above. The only way one
 * chat can exempt itself from a book the shelf switched into every chat, or one its own
 * character carries, so it is read wherever that claim is (architecture/lorebook.md coupling 1).
 */
export function chatMutedLorebookClaim(chat: Chat | null): string[] {
	return chat ? normalizeChatFeatureState(chat.featureState).mutedLorebooks : [];
}

/** The preset a chat claimed for itself, or null when it follows the app. Same liveness rule
 *  as the connection: a claim naming a preset that has since been deleted reads as no claim,
 *  and the stored id stays put so restoring the preset restores the claim. */
export function chatPresetId(chat: Chat | null): string | null {
	const claimed = chatPresetClaim(chat);
	return claimed && presetService.getEffective(claimed) ? claimed : null;
}

/**
 * The preset a story's prompt is built from, by claim. A live explicit claim wins; failing
 * that a group chat gets the bundled group default when it exists, and everything else
 * falls to the app's active effective preset. Effective on both explicit and default
 * branches, so an unsaved draft is what a chat runs either way. Surfaces holding only the
 * id ask here (the memory store's ChatCtx carries the claim the way it carries the
 * persona). A dead claim stays stored and falls through without rewriting the chat row.
 *
 * A preset is one document, so this answers for all of it at once: the items assembled, the
 * controls the macros expand against, the values those controls hold, the regex rules it
 * carries and its own prompt options. Resolve any part of that separately and a chat can be
 * metered against one preset's items while another's rules rewrite what is sent, with
 * nothing on screen saying so. The values live per preset for the same reason, so the id
 * this returns is what every reader of them keys on.
 */
export function presetForClaim(claimed: string | null, isGroup = false): PromptPreset | null {
	const explicit = claimed ? presetService.getEffective(claimed) : null;
	if (explicit) return explicit;
	if (isGroup) {
		const groupDefault = presetService.getEffective(GROUP_DEFAULT_PRESET_ID);
		if (groupDefault) return groupDefault;
	}
	return presetService.getActiveEffectivePreset();
}

/** The preset a reactive surface holding the chat builds against. */
export function chatPreset(chat: Chat | null): PromptPreset | null {
	return presetForClaim(chatPresetClaim(chat), isGroupChat(chat));
}

/** What a chat falls back to when it has no live explicit preset claim. Non-group chats
 *  always keep the app's answer; group chats prefer the bundled group default. */
export function chatPresetDefault(chat: Chat | null): PromptPreset | null {
	return presetForClaim(null, isGroupChat(chat));
}

/**
 * The persona a claim resolves to, against a persona list and the app's own choice. A claim
 * naming a persona that no longer exists reads as no claim.
 *
 * The db-sourced generation path passes the entries it read; every reactive surface goes
 * through `personaEntryFor` below, which passes the store's. Same doctrine as the lorebooks
 * and the steering notes: one rule, two sources.
 */
export function resolvePersonaId(
	claimed: string | null,
	personas: LibraryEntry[],
	appPersonaId: string | null
): string | null {
	if (claimed && personas.some((e) => e.id === claimed && e.type === 'persona')) return claimed;
	return appPersonaId;
}

/** Store-sourced twin of `resolvePersonaId`, by claim: what a surface holding only the id
 *  speaks as (the memory store's ChatCtx carries the claim the way it carries the version pin). */
export function personaEntryFor(claimed: string | null): LibraryEntry | null {
	const entries = characterLibraryStore.entries;
	const id = resolvePersonaId(claimed, entries, personaStore.activeId);
	return id ? entries.find((e) => e.id === id && e.type === 'persona') ?? null : null;
}

/** The entry a reactive surface holding the chat speaks as. */
export function chatPersonaEntry(chat: Chat | null): LibraryEntry | null {
	return personaEntryFor(chatPersonaClaim(chat));
}

/** A library entry as prompt assembly sees it. One spelling, so the meters and the send
 *  cannot describe the same persona differently. */
export function toPromptCharacter(entry: LibraryEntry | null | undefined): PromptCharacter | null {
	if (!entry) return null;
	return { name: entry.identity.name, traits: entry.data.traits, storyNotes: '' };
}
