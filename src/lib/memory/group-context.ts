/**
 * Group-chat memory helpers: speaker attribution per row and the shared cast context a
 * summary is written against. Pure, so the store and tests exercise the same rules.
 */
import type { GroupMember, Message } from '$lib/types/chat';
import type { LibraryEntryData } from '$lib/types/library';
import type { PromptCharacter } from '$lib/macros';

export interface MemorySpeakerLookup {
	charName: string;
	userName: string;
	/** Group cast labels by character id. */
	memberLabels?: ReadonlyMap<string, string>;
	/** Resolve a character that has since left the cast (or an old row's speaker id). */
	characterName?: (id: string) => string | null | undefined;
	personaName?: (id: string) => string | null | undefined;
}

/** Who one row belongs to: locked group speaker label, then character/persona name. */
export function memorySpeakerFor(
	message: Pick<Message, 'role' | 'personaId' | 'speakerCharacterId' | 'speakerName'>,
	lookup: MemorySpeakerLookup
): string {
	if (message.role === 'system') return 'System';
	if (message.role === 'assistant') {
		const locked = message.speakerName?.trim();
		if (locked) return locked;
		const speakerId = message.speakerCharacterId;
		if (speakerId) {
			const known =
				lookup.memberLabels?.get(speakerId)?.trim() || lookup.characterName?.(speakerId)?.trim();
			if (known) return known;
		}
		return lookup.charName;
	}
	if (message.personaId) {
		const name = lookup.personaName?.(message.personaId)?.trim();
		if (name) return name;
	}
	return lookup.userName;
}

export interface MemoryCastEntry {
	id: string;
	type?: 'character' | 'persona';
	identity: { name: string };
	data: LibraryEntryData;
}

export interface MemoryGroupCast {
	characters: PromptCharacter[];
	/** Every member's linked books, in cast order, deduped. */
	lorebookIds: string[];
	labels: string[];
}

/**
 * The whole cast as summary context: one labelled card per present member, each read from
 * its pinned version (never a different variant), with all linked books gathered together.
 */
export function memoryGroupCast<T extends MemoryCastEntry>(
	members: GroupMember[],
	entries: readonly T[],
	dataForVersion: (entry: T, versionId: string | null) => LibraryEntryData
): MemoryGroupCast {
	const characters: PromptCharacter[] = [];
	const lorebookIds: string[] = [];
	const labels: string[] = [];
	for (const member of [...members].sort((a, b) => a.position - b.position)) {
		const label = member.label?.trim() || member.characterId;
		labels.push(label);
		const entry = entries.find(
			(candidate) => candidate.id === member.characterId && (candidate.type ?? 'character') === 'character'
		);
		if (!entry) continue;
		const data = dataForVersion(entry, member.characterVersionId ?? null);
		characters.push({ name: label, traits: data.traits, storyNotes: '' });
		for (const id of data.lorebookIds ?? []) {
			if (!lorebookIds.includes(id)) lorebookIds.push(id);
		}
	}
	return { characters, lorebookIds, labels };
}
