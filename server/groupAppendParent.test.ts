/**
 * appendGroupMessage appends a new turn at the active leaf. A parent other than the
 * expected leaf would create a branch while claiming to append, so the server refuses it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let dataDir: string;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let serverDb: any;

beforeAll(async () => {
	dataDir = mkdtempSync(join(tmpdir(), 'chungus-group-parent-'));
	process.env.CHUNGUS_DATA_DIR = dataDir;
	({ serverDb } = await import('./db'));
	serverDb.closeForTests();
});

afterAll(() => {
	serverDb.closeForTests();
	try {
		rmSync(dataDir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
});

function character(name: string): string {
	const id = crypto.randomUUID();
	const now = Date.now();
	serverDb.insertLibraryEntry({
		id,
		type: 'character',
		identity: { name, tags: [] },
		data: { traits: {} },
		isFavorite: false,
		createdAt: now,
		updatedAt: now
	});
	return id;
}

function messageRow(chatId: string, overrides: Record<string, unknown> = {}) {
	return {
		id: crypto.randomUUID(),
		chatId,
		parentId: null,
		role: 'user',
		content: 'a line',
		personaId: null,
		branchLabel: null,
		thinking: null,
		attachments: null,
		createdAt: Date.now(),
		editedAt: null,
		model: null,
		provider: null,
		tokensPrompt: null,
		tokensCompletion: null,
		finishReason: null,
		generationMs: null,
		siblingIndex: 0,
		...overrides
	};
}

describe('appendGroupMessage parent guard', () => {
	test('refuses a parent that differs from the expected active leaf and writes nothing', () => {
		const lila = character('Lila');
		const elara = character('Elara');
		const chatId = crypto.randomUUID();
		const now = Date.now();
		serverDb.insertGroupChat(
			{
				id: chatId,
				title: 'Group',
				createdAt: now,
				updatedAt: now,
				rootMessageId: null,
				activeLeafId: null,
				canonLeafId: null,
				settings: null,
				characterId: null,
				characterVersionId: null,
				isFavorite: false,
				featureState: null,
				groupMode: 'rotate'
			},
			[lila, elara]
		);
		const start = serverDb.getChat(chatId) as any;
		const root = messageRow(chatId);
		serverDb.appendGroupMessage(root, null, start.groupRev);
		const afterRoot = serverDb.getChat(chatId) as any;
		const revBefore = (serverDb.getMessagesDelta(chatId, null) as any).rev;

		const wrongParent = messageRow(chatId, { parentId: null, role: 'assistant', content: 'branch' });
		expect(() => serverDb.appendGroupMessage(wrongParent, root.id, afterRoot.groupRev)).toThrow(
			/parent/
		);
		expect(serverDb.getMessage(wrongParent.id)).toBeNull();
		expect((serverDb.getMessagesByChat(chatId) as any[]).length).toBe(1);
		expect((serverDb.getMessagesDelta(chatId, null) as any).rev).toBe(revBefore);
		expect((serverDb.getChat(chatId) as any).activeLeafId).toBe(root.id);

		const chained = messageRow(chatId, { parentId: root.id, content: 'next' });
		expect(() => serverDb.appendGroupMessage(chained, root.id, afterRoot.groupRev)).not.toThrow();
		expect((serverDb.getChat(chatId) as any).activeLeafId).toBe(chained.id);
	});
});
