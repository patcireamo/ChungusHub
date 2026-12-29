/**
 * The story-turn placement that rides an `llm` request, so the SERVER can write the reply
 * when the generation ends (architecture/server-core.md).
 *
 * It lives here rather than in a copy per side because it is a wire shape with two consumers
 * and no compiler between them: `handleLlm` types its message structurally, so a field
 * renamed on one side alone would vanish through `JSON.stringify` with nothing failing to
 * build. Same reasoning as `SyncScope` in ./sync.ts.
 */
export interface GenerationCommit {
	chatId: string;
	/** The row the turn hangs under; null lands a root sibling (an opening scene). */
	parentId: string | null;
	/** The chat's leaf as the request leaves. The commit moves the leaf only if it still
	 *  reads that, so a reader who walked to another branch meanwhile is left where they are. */
	expectedLeafId: string | null;
	/** Claim `rootMessageId` when the chat holds none. Opening scene only. */
	claimsRoot: boolean;
	/** The lorebook scan that shaped this turn, stored on the row it produces. */
	lorebook: unknown;
	/** Ids of the 'once' steering notes this prompt resolved, spent inside the commit. */
	spendSteeringIds: string[];
	/** Group chats: the cast member chosen to answer this turn. Validated against the
	 *  chat's membership and version bindings before the provider is called. */
	speakerCharacterId?: string;
	/** Group chats: the group revision the request was prepared against. */
	expectedGroupRev?: number;
	/** Group chats: the label captured server-side at request start. A value sent by a
	 *  client is ignored and replaced before the turn is committed. */
	speakerName?: string;
}

/** Whether an inbound placement is shaped like one. Every field is checked, `spendSteeringIds`
 *  down to its elements: an id that is not a string reaches a SQL bind inside the commit
 *  transaction and throws there, which discards a reply that has already been paid for. */
export function isGenerationCommit(value: unknown): value is GenerationCommit {
	const c = value as GenerationCommit | null;
	return (
		!!c &&
		typeof c === 'object' &&
		typeof c.chatId === 'string' &&
		!!c.chatId &&
		(c.parentId === null || typeof c.parentId === 'string') &&
		(c.expectedLeafId === null || typeof c.expectedLeafId === 'string') &&
		typeof c.claimsRoot === 'boolean' &&
		Array.isArray(c.spendSteeringIds) &&
		c.spendSteeringIds.every((id) => typeof id === 'string') &&
		(c.speakerCharacterId === undefined ||
			(typeof c.speakerCharacterId === 'string' && c.speakerCharacterId.length > 0)) &&
		(c.expectedGroupRev === undefined ||
			(typeof c.expectedGroupRev === 'number' &&
				Number.isInteger(c.expectedGroupRev) &&
				c.expectedGroupRev >= 0)) &&
		(c.speakerName === undefined || typeof c.speakerName === 'string')
	);
}
