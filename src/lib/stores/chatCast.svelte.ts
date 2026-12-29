/**
 * Chat → cast index.
 *
 * A single chat casts one library character; a group chat casts its ordered members.
 * This keeps lightweight indexes so the chat lists can show whose story a chat is
 * without loading anything heavy. Resolution to names/art is lazy against the
 * character library, so renames and new art show up automatically. Alongside it we
 * keep a chatId → personaId map (the persona the chat's most recent message was sent
 * with) so the lists show whose persona a chat belongs to, NOT the global active one.
 */
import { db } from '$lib/services/database';
import { characterLibraryStore } from './characterLibrary.svelte';
import type { PortraitFocus } from '$lib/utils/portrait-focus';
import type { Chat } from '$lib/types/chat';

export interface ChatCastMember {
	libraryEntryId: string;
	name: string;
	imageUrl: string | null;
	/** Travels with the art, so every list that draws this face aims it the same way. */
	portraitFocus?: PortraitFocus;
}

interface CastSlot {
	characterId: string;
	/** Group members keep the label they were given in the group. */
	label?: string;
}

class ChatCastStore {
	// chatId → ordered cast slots (character id + optional group label).
	private castByChat = $state<Map<string, CastSlot[]>>(new Map());
	// chatId → persona id of the chat's most recent user message (or null/absent).
	private personaByChat = $state<Map<string, string | null>>(new Map());
	loaded = $state(false);

	/** Pull every chat + last-used persona once and build both indexes. */
	async load(): Promise<void> {
		const [chats, personas] = await Promise.all([db.getAllChats(), db.getLastPersonaByChat()]);
		const castMap = new Map<string, CastSlot[]>();
		for (const chat of chats) castMap.set(chat.id, this.castSlotsForChat(chat));
		this.castByChat = castMap;
		const persMap = new Map<string, string | null>();
		for (const [chatId, personaId] of Object.entries(personas)) persMap.set(chatId, personaId);
		this.personaByChat = persMap;
		this.loaded = true;
	}

	private castSlotsForChat(chat: Pick<Chat, 'characterId' | 'groupMode' | 'groupMembers'>): CastSlot[] {
		if (chat.groupMode) {
			const seen = new Set<string>();
			const order = [...(chat.groupMembers ?? [])].sort((a, b) => a.position - b.position);
			const out: CastSlot[] = [];
			for (const member of order) {
				if (seen.has(member.characterId)) continue;
				seen.add(member.characterId);
				out.push({ characterId: member.characterId, label: member.label });
			}
			return out;
		}
		return chat.characterId ? [{ characterId: chat.characterId }] : [];
	}

	/** Record/refresh a single-character chat's bound character (called by the chat store). */
	setForChat(chatId: string, characterId: string | null): void {
		this.setCastForChat(chatId, characterId ? [{ characterId }] : []);
	}

	/** Record/refresh a chat's full ordered cast (groups) or single entry. */
	setCastForChat(
		chatId: string,
		members: (string | { characterId: string; label?: string })[]
	): void {
		const seen = new Set<string>();
		const slots: CastSlot[] = [];
		for (const raw of members) {
			const slot = typeof raw === 'string' ? { characterId: raw } : raw;
			if (!slot.characterId || seen.has(slot.characterId)) continue;
			seen.add(slot.characterId);
			slots.push(slot.label ? { characterId: slot.characterId, label: slot.label } : { characterId: slot.characterId });
		}
		const next = new Map(this.castByChat);
		next.set(chatId, slots);
		this.castByChat = next;
	}

	/** Drop selected members from one chat's cast (character deletion / group removal). */
	removeCharactersFromChat(chatId: string, characterIds: string[]): void {
		if (!this.castByChat.has(chatId)) return;
		const removed = new Set(characterIds);
		const next = new Map(this.castByChat);
		const kept = (next.get(chatId) ?? []).filter((slot) => !removed.has(slot.characterId));
		next.set(chatId, kept);
		this.castByChat = next;
	}

	/** Record/refresh a chat's persona (called when a user message is sent, so the
	 *  lists stay in step with the persona that message locked in). */
	setPersonaForChat(chatId: string, personaId: string | null): void {
		const next = new Map(this.personaByChat);
		next.set(chatId, personaId);
		this.personaByChat = next;
	}

	/** Drop a chat from both indexes (after it is actually deleted). */
	removeChat(chatId: string): void {
		if (this.castByChat.has(chatId)) {
			const next = new Map(this.castByChat);
			next.delete(chatId);
			this.castByChat = next;
		}
		if (this.personaByChat.has(chatId)) {
			const next = new Map(this.personaByChat);
			next.delete(chatId);
			this.personaByChat = next;
		}
	}

	/** The characters featured in a chat, in cast order (empty for a neutral chat). */
	charactersForChat(chatId: string): ChatCastMember[] {
		const out: ChatCastMember[] = [];
		for (const slot of this.castByChat.get(chatId) ?? []) {
			const member = this.resolve(slot.characterId, slot.label);
			if (member) out.push(member);
		}
		return out;
	}

	/** The persona the chat's most recent message was sent with, resolved lazily
	 *  against the library, so a rename/new art shows up. Null if none is tracked or the
	 *  persona was since deleted. Deliberately NOT the global active persona. */
	personaForChat(chatId: string): ChatCastMember | null {
		return this.resolvePersona(this.personaByChat.get(chatId) ?? null);
	}

	/** characterId → chatIds, for character-first browsing. A group appears once per member. */
	chatsByCharacter(): Map<string, string[]> {
		const map = new Map<string, string[]>();
		for (const [chatId, slots] of this.castByChat) {
			for (const slot of slots) {
				const bucket = map.get(slot.characterId);
				if (bucket) {
					if (!bucket.includes(chatId)) bucket.push(chatId);
				} else map.set(slot.characterId, [chatId]);
			}
		}
		return map;
	}

	/** The most recently-updated single-character chat bound to a character, if any.
	 *  Group chats are deliberately excluded: clicking a character in the Library opens
	 *  their last one-on-one story, not a group they happen to appear in. */
	latestChatForCharacter(
		characterId: string,
		chats: { id: string; updatedAt: number; groupMode?: Chat['groupMode'] }[]
	): string | null {
		const ids = new Set(this.chatsByCharacter().get(characterId) ?? []);
		const candidates = chats
			.filter((c) => ids.has(c.id) && !c.groupMode)
			.sort((a, b) => b.updatedAt - a.updatedAt);
		return candidates[0]?.id ?? null;
	}

	private resolve(characterId: string, label?: string): ChatCastMember | null {
		const entry = characterLibraryStore.entries.find(
			(e) => e.id === characterId && e.type === 'character'
		);
		if (!entry) {
			// A group keeps its member label even when the card is gone, so the list
			// still names the face slot until Manage group repairs it.
			return label
				? { libraryEntryId: characterId, name: label, imageUrl: null }
				: null;
		}
		return {
			libraryEntryId: entry.id,
			name: label?.trim() || entry.identity.name,
			imageUrl: entry.identity.imageUrl ?? null,
			portraitFocus: entry.identity.portraitFocus
		};
	}

	private resolvePersona(personaId: string | null): ChatCastMember | null {
		if (!personaId) return null;
		const entry = characterLibraryStore.entries.find(
			(e) => e.id === personaId && e.type === 'persona'
		);
		if (!entry) return null;
		return {
			libraryEntryId: entry.id,
			name: entry.identity.name,
			imageUrl: entry.identity.imageUrl ?? null,
			portraitFocus: entry.identity.portraitFocus
		};
	}
}

export const chatCastStore = new ChatCastStore();
