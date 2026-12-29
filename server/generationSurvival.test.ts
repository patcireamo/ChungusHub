import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A generation must outlive the socket that asked for it, and a page that comes back must be
 * able to claim what it missed.
 *
 * This is the one test that runs the real server, because the failure it pins only exists
 * where the socket does: a phone that backgrounds its browser has the socket torn down by the
 * OS mid-reply, and nothing below the WebSocket layer can be handed that situation. It spawns
 * the executable against a throwaway data dir and a scripted model endpoint, streams a reply,
 * severs the socket while the model is still writing, and asks a second socket for the rest.
 *
 * The endpoint holds the second half of its answer behind `gate`, so the tokens it sends after
 * the cut are provably produced with nobody listening: if the server still killed generations
 * with their socket, they would never be produced at all.
 */

const TOKENS_BEFORE_CUT = ['Hel', 'lo '];
const TOKENS_AFTER_CUT = ['wor', 'ld.'];

/** The endpoint holds its second half here. Re-armed per test that needs a pause; anything
 *  else runs against a gate that is already open and streams straight through. */
let releaseGate: () => void = () => {};
let gate: Promise<void> = Promise.resolve();
function armGate(): void {
	gate = new Promise<void>((resolve) => {
		releaseGate = resolve;
	});
}

/** A second pause before the first token, for Stop-before-any-output cases. */
let releasePreGate: () => void = () => {};
let preGate: Promise<void> = Promise.resolve();
let holdTokensAtStart = false;
function armPreGate(): void {
	preGate = new Promise<void>((resolve) => {
		releasePreGate = resolve;
	});
}

/** How many completions actually reached the provider, so a refused placement can prove it
 *  stopped before the model was called. */
let modelRequests = 0;

function sse(payload: unknown): string {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

/** An OpenAI-compatible endpoint that answers /v1/models (so the base pins) and streams a
 *  chat completion in two halves with a gate between them. */
const model = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	async fetch(req) {
		const path = new URL(req.url).pathname;
		if (path === '/v1/models') {
			return Response.json({ data: [{ id: 'scripted' }] });
		}
		if (path !== '/v1/chat/completions') return new Response('Not found', { status: 404 });
		modelRequests += 1;
		// Stop before the provider has even returned response headers: the abort reaches fetch
		// itself, which is the other half of the stop-before-first-token contract.
		if (holdTokensAtStart) await preGate;

		const stream = new ReadableStream<Uint8Array>({
			async start(controller) {
				const encode = (s: string) => {
					try {
						controller.enqueue(new TextEncoder().encode(s));
					} catch {
						/* the client aborted and cancelled this response stream */
					}
				};
				for (const token of TOKENS_BEFORE_CUT) {
					encode(sse({ choices: [{ delta: { content: token } }] }));
					await Bun.sleep(10);
				}
				await gate;
				for (const token of TOKENS_AFTER_CUT) {
					encode(sse({ choices: [{ delta: { content: token } }] }));
					await Bun.sleep(10);
				}
				encode(sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
				encode(sse({ usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } }));
				encode('data: [DONE]\n\n');
				try {
					controller.close();
				} catch {
					/* already cancelled by the aborted client */
				}
			}
		});
		return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
	}
});

const scratch = mkdtempSync(join(tmpdir(), 'chungus-gen-'));
let child: ReturnType<typeof Bun.spawn>;
let origin = '';

/** Boot the real server on an OS-assigned port and read that port off its own banner. */
async function bootServer(): Promise<string> {
	child = Bun.spawn([process.execPath, 'server/index.ts'], {
		env: {
			...process.env,
			// The child is a real server, not a test process, and `bun test` puts NODE_ENV=test
			// in the environment it would inherit. config.ts reads exactly that to decide whether
			// to create the data dirs, so inheriting it boots an install with nowhere to write.
			NODE_ENV: 'production',
			CHUNGUS_PORT: '0',
			CHUNGUS_HOST: '127.0.0.1',
			CHUNGUS_DATA_DIR: join(scratch, 'data'),
			CHUNGUS_BACKUP_DIR: join(scratch, 'backups'),
			CHUNGUS_NO_OPEN: '1'
		},
		stdout: 'pipe',
		stderr: 'pipe'
	});

	let errors = '';
	void (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
			errors += decoder.decode(chunk, { stream: true });
		}
	})();

	const decoder = new TextDecoder();
	let banner = '';
	for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
		banner += decoder.decode(chunk, { stream: true });
		const match = banner.match(/http:\/\/localhost:(\d+)/);
		if (match) return `http://127.0.0.1:${match[1]}`;
	}
	await Bun.sleep(50);
	throw new Error(`The server exited before it announced a port.\nstdout:\n${banner}\nstderr:\n${errors}`);
}

/** One WebSocket, open and ready to send. */
function openSocket(clientId = crypto.randomUUID()): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(`${origin.replace('http', 'ws')}/ws?clientId=${clientId}`);
		socket.onopen = () => resolve(socket);
		socket.onerror = () => reject(new Error('The test socket would not open'));
	});
}

/** Collect frames off a socket until `done` says the test has what it waited for. */
function collect(
	socket: WebSocket,
	done: (frames: Record<string, unknown>[]) => boolean
): Promise<Record<string, unknown>[]> {
	const frames: Record<string, unknown>[] = [];
	return new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`Timed out waiting on frames. Got: ${JSON.stringify(frames)}`)),
			15_000
		);
		socket.onmessage = (event) => {
			const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
			if (frame.t === 'pong') return;
			frames.push(frame);
			if (done(frames)) {
				clearTimeout(timer);
				resolve(frames);
			}
		};
	});
}

const CONNECTION_ID = 'test-connection';

function generateRequest(id: string, commit?: Record<string, unknown>): string {
	return JSON.stringify({
		t: 'llm',
		id,
		connectionId: CONNECTION_ID,
		provider: 'openai-compatible',
		model: 'scripted',
		messages: [{ role: 'user', content: 'say hello' }],
		stream: true,
		source: 'chat',
		commit
	});
}

/** Call one bridged db method over the RPC endpoint, the same door the client uses. */
async function rpc(method: string, args: unknown[], clientId = 'test'): Promise<unknown> {
	const res = await fetch(`${origin}/api/rpc/db`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ method, args, clientId })
	});
	if (!res.ok) throw new Error(`${method} failed: ${res.status} ${await res.text()}`);
	return (await res.json()).result;
}

/** A chat holding one user turn, with the leaf on it: what a send leaves behind. */
async function seedChat(): Promise<{ chatId: string; userTurnId: string }> {
	const chatId = crypto.randomUUID();
	const userTurnId = crypto.randomUUID();
	const now = Date.now();
	await rpc('insertChat', [
		{
			id: chatId,
			title: 'A story',
			createdAt: now,
			updatedAt: now,
			rootMessageId: null,
			activeLeafId: null,
			canonLeafId: null,
			settings: null,
			characterId: null,
			characterVersionId: null
		}
	]);
	await rpc('insertMessage', [
		{ id: userTurnId, chatId, parentId: null, role: 'user', content: 'say hello', createdAt: now, siblingIndex: 0 }
	]);
	await rpc('updateChatActiveLeaf', [chatId, userTurnId]);
	return { chatId, userTurnId };
}

interface TestCharacter {
	id: string;
	name: string;
	versionId: string | null;
}

async function seedCharacter(name: string, versioned = false): Promise<TestCharacter> {
	const id = crypto.randomUUID();
	const now = Date.now();
	await rpc('insertLibraryEntry', [
		{
			id,
			type: 'character',
			identity: { name, tags: [] },
			data: { traits: {} },
			isFavorite: false,
			createdAt: now,
			updatedAt: now
		}
	]);
	let versionId: string | null = null;
	if (versioned) {
		versionId = crypto.randomUUID();
		await rpc('insertCharacterVersion', [
			{
				id: versionId,
				entryId: id,
				name: 'v1',
				data: { traits: {} },
				createdAt: now,
				updatedAt: now
			}
		]);
	}
	return { id, name, versionId };
}

interface SeededGroup {
	chatId: string;
	userMessageId: string;
	chat: {
		id: string;
		groupRev: number;
		groupMode: string;
		activeLeafId: string | null;
		groupMembers: { characterId: string; label: string }[];
	};
	characters: TestCharacter[];
}

async function seedGroup(
	members: { name: string; versioned?: boolean }[]
): Promise<SeededGroup> {
	const characters: TestCharacter[] = [];
	for (const member of members) characters.push(await seedCharacter(member.name, member.versioned));
	const chatId = crypto.randomUUID();
	const userMessageId = crypto.randomUUID();
	const now = Date.now();
	await rpc('insertGroupChat', [
		{
			id: chatId,
			title: 'Group story',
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
			groupMode: 'rotate',
			groupMembers: [],
			groupRev: 0
		},
		characters.map((c) => c.id)
	]);
	await rpc('appendGroupMessage', [
		{
			id: userMessageId,
			chatId,
			parentId: null,
			role: 'user',
			content: 'Who has the key?',
			createdAt: now + 1,
			siblingIndex: 0
		},
		null,
		0
	]);
	const chat = (await rpc('getChat', [chatId])) as SeededGroup['chat'];
	return { chatId, userMessageId, chat, characters };
}

function groupCommit(group: SeededGroup, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		chatId: group.chatId,
		parentId: group.userMessageId,
		expectedLeafId: group.userMessageId,
		claimsRoot: false,
		lorebook: null,
		spendSteeringIds: [],
		speakerCharacterId: group.characters[0].id,
		expectedGroupRev: group.chat.groupRev,
		...overrides
	};
}

async function waitUntil(check: () => Promise<boolean> | boolean, what: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await check()) return;
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
		await Bun.sleep(25);
	}
}

beforeAll(async () => {
	origin = await bootServer();
	// The registry reads the key and base URL out of connection_credentials per request, so
	// the connection has to exist before the first generation.
	const res = await fetch(`${origin}/api/rpc/db`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			method: 'setConnectionCredentials',
			args: [CONNECTION_ID, 'openai-compatible', 'test-key', `http://127.0.0.1:${model.port}/v1`],
			clientId: 'test'
		})
	});
	expect(res.status).toBe(200);
});

// The gate is module-level and the endpoint reads it mid-response, so a test that fails
// before its own `releaseGate()` would leave every later generation blocked on a promise
// nothing resolves: one real failure becomes a file of timeouts that hides which assertion
// actually broke. Opening it here runs whatever the outcome.
afterEach(() => {
	releaseGate();
	releasePreGate();
	holdTokensAtStart = false;
});

afterAll(async () => {
	child?.kill();
	// Windows will not unlink a file another process still has open, and the child holds the
	// SQLite handle until it is actually gone. Waiting on the exit is the difference between
	// a clean scratch dir and a red suite.
	await child?.exited;
	model.stop(true);
	for (let attempt = 0; attempt < 10; attempt++) {
		try {
			rmSync(scratch, { recursive: true, force: true });
			return;
		} catch {
			await Bun.sleep(100);
		}
	}
	rmSync(scratch, { recursive: true, force: true });
});

describe('a generation outlives its socket (architecture/server-core.md, WebSocket protocol)', () => {
	test('the tokens written while nobody was listening are handed to the page that comes back', async () => {
		const id = crypto.randomUUID();
		armGate();
		const first = await openSocket();

		// Watch until the model has said everything it will say before the cut.
		const early = collect(first, (frames) => {
			const content = frames.filter((f) => f.t === 'llm-token').map((f) => String(f.token)).join('');
			return content === TOKENS_BEFORE_CUT.join('');
		});
		first.send(generateRequest(id));
		const seen = await early;
		const haveContent = seen
			.filter((f) => f.t === 'llm-token')
			.map((f) => String(f.token))
			.join('').length;
		expect(haveContent).toBe(TOKENS_BEFORE_CUT.join('').length);

		// The phone goes away mid-reply. Only once the socket is gone does the model write the
		// rest, so every token after this point is produced with nothing attached to send it to.
		first.close();
		await Bun.sleep(150);
		releaseGate();
		await Bun.sleep(300);

		const second = await openSocket();
		const claimed = collect(second, (frames) => frames.some((f) => f.t === 'llm-done'));
		second.send(JSON.stringify({ t: 'llm-attach', id, haveContent, haveThinking: 0 }));
		const frames = await claimed;

		const attached = frames.find((f) => f.t === 'llm-attached');
		expect(attached).toBeDefined();
		// The remainder alone: a claim that repainted from the start would duplicate the text
		// already on screen in the page that never reloaded.
		expect(attached?.content).toBe(TOKENS_AFTER_CUT.join(''));

		const result = frames.find((f) => f.t === 'llm-done')?.result as { content: string; finishReason: string };
		expect(result.content).toBe([...TOKENS_BEFORE_CUT, ...TOKENS_AFTER_CUT].join(''));
		expect(result.finishReason).toBe('stop');
		second.close();
	}, 30_000);

	test('the reply lands in the story even though no page was ever there to write it', async () => {
		const { chatId, userTurnId } = await seedChat();
		armGate();

		const socket = await openSocket();
		const early = collect(socket, (frames) => frames.some((f) => f.t === 'llm-token'));
		socket.send(
			generateRequest(crypto.randomUUID(), {
				chatId,
				parentId: userTurnId,
				expectedLeafId: userTurnId,
				claimsRoot: false,
				lorebook: null,
				spendSteeringIds: []
			})
		);
		await early;

		// The page is gone for good: no reload, no second socket, nobody to claim anything.
		// Everything from here on is the server finishing a turn on its own.
		socket.close();
		await Bun.sleep(150);
		releaseGate();
		await Bun.sleep(500);

		const messages = (await rpc('getMessagesByChat', [chatId])) as {
			role: string;
			content: string;
			parentId: string | null;
			generationMs: number | null;
		}[];
		const reply = messages.find((m) => m.role === 'assistant');
		expect(reply).toBeDefined();
		expect(reply?.content).toBe([...TOKENS_BEFORE_CUT, ...TOKENS_AFTER_CUT].join(''));
		expect(reply?.parentId).toBe(userTurnId);
		// Clocked by the side that saw the frames, so a turn nobody watched still reports how
		// long it took.
		expect(reply?.generationMs).toBeGreaterThan(0);
	}, 30_000);

	test('a second reply for the same chat is refused while the first is still being written', async () => {
		const { chatId, userTurnId } = await seedChat();
		armGate();
		const placement = {
			chatId,
			parentId: userTurnId,
			expectedLeafId: userTurnId,
			claimsRoot: false,
			lorebook: null,
			spendSteeringIds: []
		};

		const socket = await openSocket();
		const first = collect(socket, (frames) => frames.some((f) => f.t === 'llm-token'));
		socket.send(generateRequest(crypto.randomUUID(), placement));
		await first;

		// A page that could not see the running turn (its own was discarded) sends again.
		const secondId = crypto.randomUUID();
		const refusal = collect(socket, (frames) => frames.some((f) => f.t === 'llm-error' && f.id === secondId));
		socket.send(generateRequest(secondId, placement));
		expect(String((await refusal).find((f) => f.t === 'llm-error')?.message)).toMatch(/already being written/);

		releaseGate();
		await Bun.sleep(400);
		const messages = (await rpc('getMessagesByChat', [chatId])) as { role: string }[];
		expect(messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
		socket.close();
	}, 30_000);

	// The refusal above is a dead end unless the page that meets it can reach the reply it is
	// being refused for. A reload leaves that page with no record of the request it started,
	// so this is the whole way back: ask what is running for the chat, and stop it by the id
	// that comes back. Every step here runs on a socket that never issued the generation.
	test('a page that lost its generation can find it by chat and stop it', async () => {
		const { chatId, userTurnId } = await seedChat();
		armGate();
		const placement = {
			chatId,
			parentId: userTurnId,
			expectedLeafId: userTurnId,
			claimsRoot: false,
			lorebook: null,
			spendSteeringIds: []
		};

		const starter = await openSocket();
		const started = collect(starter, (frames) => frames.some((f) => f.t === 'llm-token'));
		starter.send(generateRequest(crypto.randomUUID(), placement));
		await started;
		// The page that asked for it is gone, exactly as a discarded tab leaves it.
		starter.close();
		await Bun.sleep(150);

		const returning = await openSocket();
		const statusId = crypto.randomUUID();
		const answered = collect(returning, (f) => f.some((frame) => frame.t === 'llm-status-result'));
		returning.send(JSON.stringify({ t: 'llm-status', id: statusId, chatIds: [chatId] }));
		const running = (await answered).find((f) => f.t === 'llm-status-result')?.running as {
			chatId: string;
			requestId: string;
			runningMs: number;
		}[];
		expect(running).toHaveLength(1);
		expect(running[0].chatId).toBe(chatId);
		expect(running[0].runningMs).toBeGreaterThanOrEqual(0);

		returning.send(JSON.stringify({ t: 'llm-cancel', id: running[0].requestId }));
		await Bun.sleep(200);

		// Stopped before the gate ever opened: the endpoint still holds the rest of its answer,
		// so nothing but the cancel can have ended this.
		const after = collect(returning, (f) => f.some((frame) => frame.t === 'llm-status-result'));
		returning.send(JSON.stringify({ t: 'llm-status', id: crypto.randomUUID(), chatIds: [chatId] }));
		expect((await after).find((f) => f.t === 'llm-status-result')?.running).toEqual([]);

		// And the chat is free again: the send that was refused a moment ago now goes through.
		const second = collect(returning, (f) => f.some((frame) => frame.t === 'llm-token'));
		returning.send(generateRequest(crypto.randomUUID(), placement));
		await second;

		releaseGate();
		await Bun.sleep(400);
		returning.close();
	}, 30_000);

	// An engine call (memory, a sprite label) writes no turn, holds nothing, and has its own
	// surfaces. Reporting it would put a "reply is being written" line over a chat that is
	// free to send. The gate is armed so the call is genuinely IN FLIGHT when the question is
	// asked: a settled generation is filtered out for a second reason, which would leave this
	// green whatever the rule under test did.
	test('a call that writes no turn is not reported as a reply being written', async () => {
		const { chatId } = await seedChat();
		armGate();
		const socket = await openSocket();
		const run = collect(socket, (f) => f.some((frame) => frame.t === 'llm-token'));
		socket.send(generateRequest(crypto.randomUUID()));
		await run;

		const answered = collect(socket, (f) => f.some((frame) => frame.t === 'llm-status-result'));
		socket.send(JSON.stringify({ t: 'llm-status', id: crypto.randomUUID(), chatIds: [chatId] }));
		expect((await answered).find((f) => f.t === 'llm-status-result')?.running).toEqual([]);

		releaseGate();
		await Bun.sleep(200);
		socket.close();
	}, 30_000);

	// A frame with no id correlates with nothing, so it must be dropped rather than answered:
	// an answer whose `id` key is missing reaches the client's pending map as `undefined`,
	// matches no entry, and leaves the real pending it was meant for waiting forever.
	test('a status request with no id is dropped, not answered', async () => {
		const { chatId } = await seedChat();
		const socket = await openSocket();
		const good = crypto.randomUUID();
		const answered = collect(socket, (f) => f.some((frame) => frame.t === 'llm-status-result'));
		socket.send(JSON.stringify({ t: 'llm-status', chatIds: [chatId] }));
		socket.send(JSON.stringify({ t: 'llm-status', id: good, chatIds: [chatId] }));
		const results = (await answered).filter((f) => f.t === 'llm-status-result');
		expect(results).toHaveLength(1);
		expect(results[0].id).toBe(good);
		socket.close();
	}, 15_000);

	test('a claim on a generation the server never had is answered, not left hanging', async () => {
		const socket = await openSocket();
		const frames = collect(socket, (f) => f.some((frame) => frame.t === 'llm-attach-miss'));
		socket.send(JSON.stringify({ t: 'llm-attach', id: 'never-existed', haveContent: 0, haveThinking: 0 }));
		expect((await frames)[0]?.t).toBe('llm-attach-miss');
		socket.close();
	}, 15_000);

	test('a released generation is forgotten, so its id cannot be claimed twice', async () => {
		const id = crypto.randomUUID();
		const socket = await openSocket();
		const run = collect(socket, (f) => f.some((frame) => frame.t === 'llm-done'));
		socket.send(generateRequest(id));
		await run;

		socket.send(JSON.stringify({ t: 'llm-release', id }));
		await Bun.sleep(100);

		const claim = collect(socket, (f) => f.some((frame) => frame.t === 'llm-attach-miss'));
		socket.send(JSON.stringify({ t: 'llm-attach', id, haveContent: 0, haveThinking: 0 }));
		expect((await claim)[0]?.t).toBe('llm-attach-miss');
		socket.close();
	}, 30_000);

	test('bad group placements are refused before the provider is called', async () => {
		const socket = await openSocket();
		const group = await seedGroup([{ name: 'Lila' }, { name: 'Elara' }]);
		const other = await seedChat();
		const beforeRequests = modelRequests;

		async function expectRefused(commit: Record<string, unknown>, pattern: RegExp): Promise<void> {
			const id = crypto.randomUUID();
			const frames = collect(socket, (f) =>
				f.some((frame) => frame.t === 'llm-error' && frame.id === id)
			);
			socket.send(generateRequest(id, commit));
			const got = await frames;
			const failure = got.find((frame) => frame.t === 'llm-error' && frame.id === id);
			expect(String(failure?.message)).toMatch(pattern);
		}

		await expectRefused(
			{ ...groupCommit(group), chatId: crypto.randomUUID(), parentId: null, expectedLeafId: null },
			/does not exist/i
		);
		await expectRefused(groupCommit(group, { parentId: crypto.randomUUID() }), /parent.*does not exist/i);
		await expectRefused(groupCommit(group, { parentId: other.userTurnId }), /another chat/i);

		const noSpeaker = groupCommit(group);
		delete noSpeaker.speakerCharacterId;
		await expectRefused(noSpeaker, /speakerCharacterId/);
		await expectRefused(
			groupCommit(group, { speakerCharacterId: crypto.randomUUID() }),
			/not a member.*Manage group/i
		);

		// Stale group revision, after a cast edit that bumps it (also proves the RPC is open).
		const staleRev = group.chat.groupRev;
		await rpc('updateChatGroup', [
			group.chatId,
			staleRev,
			'manual',
			group.chat.groupMembers.map((m) => ({ characterId: m.characterId, characterVersionId: null, muted: true }))
		]);
		await expectRefused(
			groupCommit(group, { expectedGroupRev: staleRev }),
			/changed.*revision|revision.*current/i
		);

		// A second device moved the group's active leaf; the old leaf is refused before
		// the provider is called, even though the cast revision itself still matches.
		const movedGroup = await seedGroup([{ name: 'Moved Lila' }, { name: 'Moved Elara' }]);
		const movedReplyId = crypto.randomUUID();
		await rpc('appendGroupMessage', [
			{
				id: movedReplyId,
				chatId: movedGroup.chatId,
				parentId: movedGroup.userMessageId,
				role: 'assistant',
				content: 'Moved here.',
				speakerCharacterId: movedGroup.characters[0].id,
				createdAt: Date.now() + 2,
				siblingIndex: 0
			},
			movedGroup.userMessageId,
			movedGroup.chat.groupRev
		]);
		await expectRefused(
			groupCommit(movedGroup, { parentId: movedReplyId, expectedLeafId: movedGroup.userMessageId }),
			/moved to another branch/i
		);

		// A member whose card gained versions after the group was made has no bound version.
		const unversioned = await seedGroup([{ name: 'Unversioned' }, { name: 'Other' }]);
		const versionId = crypto.randomUUID();
		await rpc('insertCharacterVersion', [
			{
				id: versionId,
				entryId: unversioned.characters[0].id,
				name: 'later',
				data: { traits: {} },
				createdAt: Date.now(),
				updatedAt: Date.now()
			}
		]);
		await expectRefused(groupCommit(unversioned), /no pinned character version.*Manage group/i);

		// Single chats must not carry a group speaker, and a bad version pin is refused too.
		await expectRefused(
			{
				chatId: other.chatId,
				parentId: other.userTurnId,
				expectedLeafId: other.userTurnId,
				claimsRoot: false,
				lorebook: null,
				spendSteeringIds: [],
				speakerCharacterId: crypto.randomUUID()
			},
			/only group chats/i
		);
		const solo = await seedCharacter('Solo');
		const pinnedChatId = crypto.randomUUID();
		const pinnedUser = crypto.randomUUID();
		const now = Date.now();
		await rpc('insertChat', [
			{
				id: pinnedChatId,
				title: 'Pinned',
				createdAt: now,
				updatedAt: now,
				rootMessageId: null,
				activeLeafId: null,
				canonLeafId: null,
				settings: null,
				characterId: solo.id,
				characterVersionId: crypto.randomUUID()
			}
		]);
		await rpc('insertMessage', [
			{ id: pinnedUser, chatId: pinnedChatId, parentId: null, role: 'user', content: 'hello', createdAt: now, siblingIndex: 0 }
		]);
		await rpc('updateChatActiveLeaf', [pinnedChatId, pinnedUser]);
		await expectRefused(
			{
				chatId: pinnedChatId,
				parentId: pinnedUser,
				expectedLeafId: pinnedUser,
				claimsRoot: false,
				lorebook: null,
				spendSteeringIds: []
			},
			/character version.*Repin/i
		);

		expect(modelRequests).toBe(beforeRequests);
		socket.close();
	}, 30_000);

	test('a group reply keeps its server-resolved speaker after the socket closes, and reattach ends it', async () => {
		const group = await seedGroup([{ name: 'Lila' }, { name: 'Elara' }]);
		const id = crypto.randomUUID();
		armGate();
		const first = await openSocket();
		const early = collect(
			first,
			(f) =>
				f
					.filter((frame) => frame.t === 'llm-token')
					.map((frame) => String(frame.token))
					.join('') === TOKENS_BEFORE_CUT.join('')
		);
		first.send(
			generateRequest(
				id,
				groupCommit(group, { speakerCharacterId: group.characters[0].id, speakerName: 'Impostor' })
			)
		);
		await early;
		first.close();
		await Bun.sleep(150);
		releaseGate();

		let landed: any = null;
		await waitUntil(async () => {
			const messages = (await rpc('getMessagesByChat', [group.chatId])) as any[];
			landed = messages.find((m) => m.role === 'assistant');
			return !!landed;
		}, 'group reply to commit with no socket attached');

		const expected = [...TOKENS_BEFORE_CUT, ...TOKENS_AFTER_CUT].join('').trim();
		expect(landed.content).toBe(expected);
		expect(landed.speakerCharacterId).toBe(group.characters[0].id);
		expect(landed.speakerName).toBe('Lila');
		expect(((await rpc('getChat', [group.chatId])) as any).activeLeafId).toBe(landed.id);

		const second = await openSocket();
		const claimed = collect(second, (f) => f.some((frame) => frame.t === 'llm-done'));
		second.send(
			JSON.stringify({
				t: 'llm-attach',
				id,
				haveContent: TOKENS_BEFORE_CUT.join('').length,
				haveThinking: 0
			})
		);
		const frames = await claimed;
		expect(frames.find((frame) => frame.t === 'llm-attached')?.content).toBe(TOKENS_AFTER_CUT.join(''));
		expect(frames.find((frame) => frame.t === 'llm-done')?.committedMessageId).toBe(landed.id);
		second.send(JSON.stringify({ t: 'llm-release', id }));
		second.close();
	}, 30_000);

	test('stop before the first token writes no row, and after one token keeps the partial group reply', async () => {
		const group = await seedGroup([{ name: 'Lila' }, { name: 'Elara' }]);
		const socket = await openSocket();

		// Stop before any token: the provider request aborts cleanly with no committed row.
		const beforeRequests = modelRequests;
		holdTokensAtStart = true;
		armPreGate();
		const firstId = crypto.randomUUID();
		const firstEnd = collect(socket, (f) =>
			f.some((frame) => frame.t === 'llm-done' || frame.t === 'llm-error')
		);
		socket.send(generateRequest(firstId, groupCommit(group)));
		await waitUntil(() => modelRequests > beforeRequests, 'provider request to start');
		socket.send(JSON.stringify({ t: 'llm-cancel', id: firstId }));
		const firstFrames = await firstEnd;
		expect(firstFrames.find((frame) => frame.t === 'llm-error')).toBeUndefined();
		const firstDone = firstFrames.find((frame) => frame.t === 'llm-done');
		expect(firstDone?.committedMessageId).toBeNull();
		expect((firstDone?.result as { finishReason?: string })?.finishReason).toBe('cancelled');
		releasePreGate();
		holdTokensAtStart = false;

		let messages = (await rpc('getMessagesByChat', [group.chatId])) as any[];
		expect(messages.filter((m) => m.role === 'assistant')).toHaveLength(0);
		expect(((await rpc('getChat', [group.chatId])) as any).activeLeafId).toBe(group.userMessageId);

		// Stop after the first half: the streamed text lives on under its group speaker.
		armGate();
		const secondId = crypto.randomUUID();
		const early = collect(
			socket,
			(f) =>
				f
					.filter((frame) => frame.t === 'llm-token')
					.map((frame) => String(frame.token))
					.join('') === TOKENS_BEFORE_CUT.join('')
		);
		socket.send(generateRequest(secondId, groupCommit(group)));
		await early;
		const secondEnd = collect(socket, (f) =>
			f.some((frame) => frame.t === 'llm-done' || frame.t === 'llm-error')
		);
		socket.send(JSON.stringify({ t: 'llm-cancel', id: secondId }));
		const secondFrames = await secondEnd;
		expect(secondFrames.find((frame) => frame.t === 'llm-error')).toBeUndefined();
		const secondDone = secondFrames.find((frame) => frame.t === 'llm-done');
		expect(secondDone?.committedMessageId).toBeTruthy();
		expect((secondDone?.result as { finishReason?: string })?.finishReason).toBe('cancelled');

		messages = (await rpc('getMessagesByChat', [group.chatId])) as any[];
		const replies = messages.filter((m) => m.role === 'assistant');
		expect(replies).toHaveLength(1);
		expect(replies[0].content).toBe('Hello');
		expect(replies[0].speakerCharacterId).toBe(group.characters[0].id);
		expect(replies[0].speakerName).toBe('Lila');
		expect(((await rpc('getChat', [group.chatId])) as any).activeLeafId).toBe(replies[0].id);
		releaseGate();
		socket.close();
	}, 30_000);

	test('deleting a library card tells other devices their group chats changed, including repeated bulk deletes', async () => {
		const group = await seedGroup([{ name: 'Lila' }, { name: 'Elara' }, { name: 'Ivy' }]);
		const watcher = await openSocket('watcher-device');

		const firstRound = collect(
			watcher,
			(frames) =>
				frames.some((frame) => frame.t === 'sync' && frame.scope === 'chats') &&
				frames.some((frame) => frame.t === 'sync' && frame.scope === 'library')
		);
		const firstResult = await rpc('deleteLibraryEntry', [group.characters[0].id], 'bulk-caller');
		expect(firstResult).toBeNull();
		await firstRound;

		const secondRound = collect(watcher, (frames) =>
			frames.some((frame) => frame.t === 'sync' && frame.scope === 'chats')
		);
		await rpc('deleteLibraryEntry', [group.characters[1].id], 'bulk-caller');
		await secondRound;

		const chat = (await rpc('getChat', [group.chatId], 'bulk-caller')) as any;
		expect(chat.groupMembers.map((m: { characterId: string }) => m.characterId)).toEqual([
			group.characters[2].id
		]);
		expect(chat.groupRev).toBeGreaterThanOrEqual(group.chat.groupRev + 2);
		watcher.close();
	}, 15_000);

	test('llm-status names the group speaker so a reloaded page shows the right face', async () => {
		const group = await seedGroup([{ name: 'Lila' }, { name: 'Elara' }]);
		armGate();
		const starter = await openSocket();
		const started = collect(starter, (frames) => frames.some((frame) => frame.t === 'llm-token'));
		starter.send(generateRequest(crypto.randomUUID(), groupCommit(group)));
		await started;
		starter.close();
		await Bun.sleep(150);

		const returning = await openSocket();
		const answered = collect(returning, (frames) =>
			frames.some((frame) => frame.t === 'llm-status-result')
		);
		returning.send(JSON.stringify({ t: 'llm-status', id: crypto.randomUUID(), chatIds: [group.chatId] }));
		const running = (await answered).find((frame) => frame.t === 'llm-status-result')?.running as {
			requestId: string;
			speakerCharacterId?: string | null;
			speakerName?: string | null;
		}[];
		expect(running).toHaveLength(1);
		expect(running[0].speakerCharacterId).toBe(group.characters[0].id);
		expect(running[0].speakerName).toBe('Lila');
		returning.send(JSON.stringify({ t: 'llm-cancel', id: running[0].requestId }));
		await Bun.sleep(200);
		releaseGate();
		returning.close();
	}, 15_000);
});
