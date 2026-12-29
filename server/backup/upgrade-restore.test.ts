/**
 * Etappe 1 against a real, isolated 1.1.1-shaped install: no real user data is touched.
 *
 * It opens a v45 database through the actual server boot (so the pre-upgrade snapshot lands
 * before migrations), saves and duplicates a two-character group with speaker attribution,
 * restarts the server, snapshots the groups, restores them into a separate data folder, and
 * finally puts the pre-upgrade snapshot back into another separate folder as the v45 state.
 */
import { describe, test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { LATEST_SCHEMA_VERSION, MIGRATIONS_FOR_TESTS, schemaVersionOnDisk } from '../db';
import { createSnapshot } from './snapshot';
import { listSnapshots, readManifest } from './manifest';

const OLD_CHAT = 'legacy-single';
const ORPHAN_CHAT = 'legacy-orphan';
const GROUP_CHAT = 'group-main';

const migrations = [...MIGRATIONS_FOR_TESTS].sort((a, b) => a.version - b.version);

function seedV45Database(dbPath: string): void {
	const db = new Database(dbPath, { create: true });
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('PRAGMA foreign_keys = ON');
	db.exec(
		'CREATE TABLE _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)'
	);
	for (const migration of migrations) {
		if (migration.version > 45) break;
		db.exec(migration.sql);
		db.run('INSERT INTO _migrations (version, name, applied_at) VALUES (?, ?, ?)', [
			migration.version,
			migration.name,
			1
		]);
	}

	const now = 1_700_000_000_000;
	const insertCharacter = (id: string, name: string, versionId: string) => {
		db.run(
			'INSERT INTO character_library (id, type, data_json, is_favorite, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
			[
				id,
				'character',
				JSON.stringify({
					identity: { name },
					data: { traits: { firstMessage: '' } },
					defaultVersionId: versionId
				}),
				now,
				now
			]
		);
		db.run(
			'INSERT INTO character_versions (id, entry_id, name, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
			[
				versionId,
				id,
				name,
				JSON.stringify({ identity: { name }, data: { traits: { firstMessage: '' } } }),
				now,
				now
			]
		);
	};
	insertCharacter('aria', 'Aria', 'aria-v1');
	insertCharacter('bram', 'Bram', 'bram-v1');
	db.run(
		`INSERT INTO connection_credentials (connection_id, provider, api_key_encrypted, base_url, updated_at, extra_headers)
		 VALUES ('conn-1', 'openai-compatible', 'sk-test', 'http://127.0.0.1/v1', ?, '{"X-Test":"1"}')`,
		[now]
	);

	db.run(
		`INSERT INTO chats (id, title, created_at, updated_at, root_message_id, active_leaf_id, canon_leaf_id,
		 settings_json, character_id, character_version_id, feature_state, is_favorite, seeded_greetings, messages_rev)
		 VALUES (?, 'Old single story', ?, ?, 'old-user', 'old-reply', 'old-user',
		 '{"model":"x"}', 'aria', 'aria-v1', '{"persona":"p1"}', 1, '["Hello"]', 2)`,
		[OLD_CHAT, now, now + 10]
	);
	db.run(
		`INSERT INTO messages (id, chat_id, parent_id, role, content, persona_id, created_at, sibling_index, rev)
		 VALUES ('old-user', ?, NULL, 'user', 'Hello?', 'p1', ?, 0, 1)`,
		[OLD_CHAT, now + 1]
	);
	db.run(
		`INSERT INTO messages (id, chat_id, parent_id, role, content, created_at, sibling_index, rev)
		 VALUES ('old-reply', ?, 'old-user', 'assistant', 'Hi there.', ?, 0, 2)`,
		[OLD_CHAT, now + 2]
	);

	db.run(
		`INSERT INTO chats (id, title, created_at, updated_at, root_message_id, active_leaf_id, messages_rev)
		 VALUES (?, 'Orphaned single', ?, ?, 'orphan-user', 'orphan-user', 1)`,
		[ORPHAN_CHAT, now, now]
	);
	db.run(
		`INSERT INTO messages (id, chat_id, parent_id, role, content, created_at, sibling_index, rev)
		 VALUES ('orphan-user', ?, NULL, 'user', 'Still readable.', ?, 0, 1)`,
		[ORPHAN_CHAT, now]
	);
	db.close();
}

const OLD_CHAT_COLUMNS =
	'id, title, created_at, updated_at, root_message_id, active_leaf_id, canon_leaf_id, settings_json, ' +
	'character_id, character_version_id, feature_state, is_favorite, seeded_greetings, messages_rev';
const OLD_MESSAGE_COLUMNS = 'id, chat_id, parent_id, role, content, persona_id, created_at, sibling_index, rev';

interface V45Rows {
	chats: unknown[];
	messages: unknown[];
}

function readV45Rows(dbPath: string): V45Rows {
	const db = new Database(dbPath, { readwrite: true, create: false });
	try {
		return {
			chats: db
				.query(
					`SELECT ${OLD_CHAT_COLUMNS} FROM chats WHERE id IN ('${OLD_CHAT}', '${ORPHAN_CHAT}') ORDER BY id`
				)
				.all(),
			messages: db
				.query(
					`SELECT ${OLD_MESSAGE_COLUMNS} FROM messages WHERE chat_id IN ('${OLD_CHAT}', '${ORPHAN_CHAT}') ORDER BY id`
				)
				.all()
		};
	} finally {
		db.close();
	}
}

function maxMigration(dbPath: string): number {
	const db = new Database(dbPath, { readwrite: true, create: false });
	try {
		return (db.query('SELECT MAX(version) AS v FROM _migrations').get() as { v: number }).v;
	} finally {
		db.close();
	}
}

function tableNames(dbPath: string): string[] {
	const db = new Database(dbPath, { readwrite: true, create: false });
	try {
		return (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
			(row) => row.name
		);
	} finally {
		db.close();
	}
}

function columns(dbPath: string, table: string): string[] {
	const db = new Database(dbPath, { readwrite: true, create: false });
	try {
		return (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name);
	} finally {
		db.close();
	}
}

function queryAll<T>(dbPath: string, sql: string, params: unknown[] = []): T[] {
	const db = new Database(dbPath, { readwrite: true, create: false });
	try {
		return db.query(sql).all(...(params as never[])) as T[];
	} finally {
		db.close();
	}
}

function queryOne<T>(dbPath: string, sql: string, params: unknown[] = []): T {
	const db = new Database(dbPath, { readwrite: true, create: false });
	try {
		return db.query(sql).get(...(params as never[])) as T;
	} finally {
		db.close();
	}
}

interface Booted {
	origin: string;
	stop: () => Promise<void>;
}

async function bootServer(dataDir: string, backupDir: string): Promise<Booted> {
	const child = Bun.spawn([process.execPath, join(process.cwd(), 'server/index.ts')], {
		// Keep the server's BASE_DIR (and any chungushub.config.json it writes) inside the
		// throwaway root instead of the repository checkout.
		cwd: dirname(dataDir),
		env: {
			...process.env,
			NODE_ENV: 'production',
			CHUNGUS_PORT: '0',
			CHUNGUS_HOST: '127.0.0.1',
			CHUNGUS_DATA_DIR: dataDir,
			CHUNGUS_BACKUP_DIR: backupDir,
			CHUNGUS_NO_OPEN: '1',
			CHUNGUS_SKIP_UPGRADE_BACKUP: '0'
		},
		stdout: 'pipe',
		stderr: 'pipe'
	});
	let stdout = '';
	let stderr = '';
	const decoder = new TextDecoder();
	let announce: (origin: string) => void = () => {};
	const announced = new Promise<string>((resolve) => {
		announce = resolve;
	});
	void (async () => {
		for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
			stdout += decoder.decode(chunk, { stream: true });
			const match = stdout.match(/http:\/\/localhost:(\d+)/);
			if (match) announce(`http://127.0.0.1:${match[1]}`);
		}
	})();
	void (async () => {
		for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
			stderr += decoder.decode(chunk, { stream: true });
		}
	})();

	const origin = await Promise.race([
		announced,
		child.exited.then((code) => {
			throw new Error(`Server exited before announcing a port (${code}).\nstdout:\n${stdout}\nstderr:\n${stderr}`);
		}),
		Bun.sleep(20_000).then(() => {
			child.kill();
			throw new Error(`Server did not announce a port in 20s.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
		})
	]);
	return {
		origin,
		stop: async () => {
			child.kill();
			await child.exited;
		}
	};
}

async function rpc(origin: string, method: string, args: unknown[]): Promise<any> {
	const res = await fetch(`${origin}/api/rpc/db`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ method, args, clientId: 'upgrade-test' })
	});
	const body = await res.text();
	if (!res.ok) throw new Error(`${method} failed (${res.status}): ${body}`);
	return (JSON.parse(body) as { result: unknown }).result;
}

/** Apply a snapshot into another data folder through the real restore module in a clean process,
 *  so neither the live server nor the test process ever opens the migrated database. */
async function restoreInto(snapshotId: string, dataDir: string, backupDir: string): Promise<void> {
	const restoreModule = pathToFileURL(join(process.cwd(), 'server/backup/restore.ts')).href;
	const script = `
		(async () => {
			const { beginRestore, resumeInterruptedRestore } = await import(${JSON.stringify(restoreModule)});
			beginRestore(process.env.CHUNGUS_RESTORE_SNAPSHOT);
			const done = await resumeInterruptedRestore();
			if (done !== process.env.CHUNGUS_RESTORE_SNAPSHOT) {
				throw new Error('restore did not apply ' + process.env.CHUNGUS_RESTORE_SNAPSHOT + ', got ' + done);
			}
		})().catch((error) => {
			console.error(error);
			process.exit(1);
		});
	`;
	const child = Bun.spawn([process.execPath, '-e', script], {
		cwd: process.cwd(),
		env: {
			...process.env,
			NODE_ENV: 'production',
			CHUNGUS_DATA_DIR: dataDir,
			CHUNGUS_BACKUP_DIR: backupDir,
			CHUNGUS_RESTORE_SNAPSHOT: snapshotId,
			CHUNGUS_NO_OPEN: '1'
		},
		stdout: 'pipe',
		stderr: 'pipe'
	});
	const stdout = new Response(child.stdout as ReadableStream).text();
	const stderr = new Response(child.stderr as ReadableStream).text();
	const code = await child.exited;
	if (code !== 0) {
		throw new Error(`Restore helper failed (${code}).\nstdout:\n${await stdout}\nstderr:\n${await stderr}`);
	}
}

function groupMessage(
	id: string,
	chatId: string,
	role: 'user' | 'assistant',
	content: string,
	parentId: string | null,
	speakerCharacterId: string | null,
	createdAt: number
): Record<string, unknown> {
	return {
		id,
		chatId,
		parentId,
		role,
		content,
		personaId: null,
		speakerCharacterId,
		speakerName: speakerCharacterId ? undefined : null,
		branchLabel: null,
		thinking: null,
		attachments: null,
		createdAt,
		editedAt: null,
		minorEditedAt: null,
		spriteLabel: null,
		model: null,
		provider: null,
		tokensPrompt: null,
		tokensCompletion: null,
		finishReason: null,
		generationMs: null,
		firstTokenMs: null,
		reasoningMs: null,
		lorebook: null,
		siblingIndex: 0
	};
}

describe('1.1.1 -> 46 upgrade and group backup/restore on isolated data', () => {
	test(
		'backs up before migrating, keeps old single chats, saves/duplicates/restarts a group, restores it, and returns to an untouched v45 copy elsewhere',
		async () => {
			const root = mkdtempSync(join(tmpdir(), 'chungus-upgrade-'));
			const liveData = join(root, 'live-data');
			const backupDir = join(root, 'backups');
			const restoredGroups = join(root, 'restored-groups');
			const restoredV45 = join(root, 'restored-v45');
			mkdirSync(liveData, { recursive: true });
			mkdirSync(restoredGroups, { recursive: true });
			mkdirSync(restoredV45, { recursive: true });
			// The server treats its cwd as BASE_DIR; give its boot sweeps the shipped presets
			// without letting it write a config file or defaults into the repository.
			mkdirSync(join(root, 'defaults'), { recursive: true });
			cpSync(join(process.cwd(), 'defaults', 'presets'), join(root, 'defaults', 'presets'), {
				recursive: true
			});

			const savedEnv = {
				data: process.env.CHUNGUS_DATA_DIR,
				backup: process.env.CHUNGUS_BACKUP_DIR
			};
			process.env.CHUNGUS_DATA_DIR = liveData;
			process.env.CHUNGUS_BACKUP_DIR = backupDir;

			let server: Booted | null = null;
			try {
				seedV45Database(join(liveData, 'chungushub.db'));
				const beforeV45 = readV45Rows(join(liveData, 'chungushub.db'));

				// ----- First boot: pre-upgrade backup happens before 45 -> 46 migration -----
				server = await bootServer(liveData, backupDir);
				const firstOrigin = server.origin;

				const preUpgrade = listSnapshots().snapshots.find((snapshot) => snapshot.kind === 'preUpgrade');
				expect(preUpgrade).toBeDefined();
				expect(preUpgrade!.schemaVersion).toBe(45);
				const preUpgradeDb = join(backupDir, preUpgrade!.id, 'data', 'chungushub.db');
				expect(existsSync(preUpgradeDb)).toBe(true);
				expect(maxMigration(preUpgradeDb)).toBe(45);
				expect(tableNames(preUpgradeDb)).not.toContain('chat_group_members');
				expect(readV45Rows(preUpgradeDb)).toEqual(beforeV45);

				const liveDb = join(liveData, 'chungushub.db');
				expect(maxMigration(liveDb)).toBe(LATEST_SCHEMA_VERSION);
				expect(maxMigration(liveDb)).toBeGreaterThanOrEqual(46);

				const oldChat = await rpc(firstOrigin, 'getChat', [OLD_CHAT]);
				expect(oldChat.title).toBe('Old single story');
				expect(oldChat.characterId).toBe('aria');
				expect(oldChat.characterVersionId).toBe('aria-v1');
				expect(oldChat.groupMode).toBeNull();
				expect(oldChat.groupMembers).toEqual([]);
				expect(oldChat.groupRev).toBe(0);
				const oldMessages = await rpc(firstOrigin, 'getMessagesByChat', [OLD_CHAT]);
				expect(oldMessages.map((m: any) => m.content)).toEqual(['Hello?', 'Hi there.']);
				expect(oldMessages.every((m: any) => m.speakerCharacterId === null && m.speakerName === null)).toBe(true);
				const orphan = await rpc(firstOrigin, 'getChat', [ORPHAN_CHAT]);
				expect(orphan.groupMode).toBeNull();
				expect(orphan.groupMembers).toEqual([]);

				// ----- Save a group with two characters, and reject invalid creations whole -----
				const createdAt = Date.now();
				const groupChat = {
					id: GROUP_CHAT,
					title: 'Aria, Bram - old story',
					createdAt,
					updatedAt: createdAt,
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
				};
				await rpc(firstOrigin, 'insertGroupChat', [groupChat, ['aria', 'bram']]);
				const created = await rpc(firstOrigin, 'getChat', [GROUP_CHAT]);
				expect(created.groupMode).toBe('rotate');
				expect(created.characterId).toBeNull();
				expect(created.characterVersionId).toBeNull();
				expect(created.groupRev).toBe(0);
				expect(created.groupMembers).toEqual([
					{ characterId: 'aria', characterVersionId: 'aria-v1', position: 0, muted: false, label: 'Aria' },
					{ characterId: 'bram', characterVersionId: 'bram-v1', position: 1, muted: false, label: 'Bram' }
				]);

				for (const [badId, ids] of [
					['group-solo', ['aria']],
					['group-duplicate', ['aria', 'aria']],
					['group-ghost', ['aria', 'nobody']]
				] as const) {
					await expect(
						rpc(firstOrigin, 'insertGroupChat', [{ ...groupChat, id: badId, title: badId }, [...ids]])
					).rejects.toThrow();
					expect(await rpc(firstOrigin, 'getChat', [badId])).toBeNull();
				}

				// ----- Group answers lock their speaker; duplicate carries cast and speakers -----
				await rpc(firstOrigin, 'appendGroupMessage', [
					groupMessage('group-user', GROUP_CHAT, 'user', 'Who has the key?', null, null, createdAt + 100),
					null,
					0
				]);
				await rpc(firstOrigin, 'appendGroupMessage', [
					groupMessage('group-aria', GROUP_CHAT, 'assistant', 'I have it.', 'group-user', 'aria', createdAt + 200),
					'group-user',
					0
				]);
				const storedReply = await rpc(firstOrigin, 'getMessage', ['group-aria']);
				expect(storedReply.speakerCharacterId).toBe('aria');
				expect(storedReply.speakerName).toBe('Aria');

				const copyId = await rpc(firstOrigin, 'duplicateChat', [
					{ chatId: GROUP_CHAT, title: 'Aria, Bram - duplicate', includeMemory: false }
				]);
				expect(typeof copyId).toBe('string');
				expect(copyId).not.toBe(GROUP_CHAT);
				const copied = await rpc(firstOrigin, 'getChat', [copyId]);
				expect(copied.groupMode).toBe('rotate');
				expect(copied.groupMembers).toEqual(created.groupMembers);
				const copiedMessages = await rpc(firstOrigin, 'getMessagesByChat', [copyId]);
				expect(copiedMessages.map((m: any) => [m.role, m.content, m.speakerCharacterId, m.speakerName])).toEqual([
					['user', 'Who has the key?', null, null],
					['assistant', 'I have it.', 'aria', 'Aria']
				]);

				// ----- Restart: same database, no second pre-upgrade backup -----
				await server.stop();
				server = null;
				const snapshotsBeforeRestart = listSnapshots().snapshots.length;
				server = await bootServer(liveData, backupDir);
				expect(listSnapshots().snapshots.length).toBe(snapshotsBeforeRestart);

				const afterRestart = await rpc(server.origin, 'getChat', [GROUP_CHAT]);
				expect(afterRestart.groupMembers).toEqual(created.groupMembers);
				expect(afterRestart.activeLeafId).toBe('group-aria');
				const messagesAfterRestart = await rpc(server.origin, 'getMessagesByChat', [GROUP_CHAT]);
				expect(messagesAfterRestart.find((m: any) => m.id === 'group-aria')).toMatchObject({
					speakerCharacterId: 'aria',
					speakerName: 'Aria'
				});
				const copyAfterRestart = await rpc(server.origin, 'getChat', [copyId]);
				expect(copyAfterRestart.groupMembers).toEqual(created.groupMembers);
				expect(
					(await rpc(server.origin, 'getMessagesByChat', [copyId])).map((m: any) => [m.speakerCharacterId, m.speakerName])
				).toEqual([
					[null, null],
					['aria', 'Aria']
				]);

				await server.stop();
				server = null;

				// No failed creation left a chat or member rows behind.
				for (const badId of ['group-solo', 'group-duplicate', 'group-ghost']) {
					expect(queryOne<{ n: number }>(liveDb, 'SELECT COUNT(*) AS n FROM chats WHERE id = ?', [badId])).toEqual({
						n: 0
					});
					expect(
						queryOne<{ n: number }>(liveDb, 'SELECT COUNT(*) AS n FROM chat_group_members WHERE chat_id = ?', [badId])
					).toEqual({ n: 0 });
				}

				// ----- A backup taken after the restart restores the group into another folder -----
				const groupsSnapshot = await createSnapshot({ kind: 'manual', label: 'Groups after restart' });
				expect(groupsSnapshot.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
				expect(groupsSnapshot.summary.chats).toBe(4);
				expect(groupsSnapshot.summary.messages).toBe(7);

				// Something in the restore target that the swap must remove.
				mkdirSync(join(restoredGroups, 'images', 'characters'), { recursive: true });
				writeFileSync(join(restoredGroups, 'images', 'characters', 'decoy.png'), 'DECOY');

				await restoreInto(groupsSnapshot.id, restoredGroups, backupDir);
				const restoredDb = join(restoredGroups, 'chungushub.db');
				expect(existsSync(join(restoredGroups, 'images', 'characters', 'decoy.png'))).toBe(false);
				expect(maxMigration(restoredDb)).toBe(LATEST_SCHEMA_VERSION);
				expect(
					queryAll<{ character_id: string; position: number; label: string }>(
						restoredDb,
						'SELECT character_id, position, label FROM chat_group_members WHERE chat_id = ? ORDER BY position',
						[GROUP_CHAT]
					)
				).toEqual([
					{ character_id: 'aria', position: 0, label: 'Aria' },
					{ character_id: 'bram', position: 1, label: 'Bram' }
				]);
				expect(
					queryAll<{ speaker_character_id: string | null; speaker_name: string | null }>(
						restoredDb,
						'SELECT speaker_character_id, speaker_name FROM messages WHERE chat_id = ? ORDER BY created_at',
						[GROUP_CHAT]
					)
				).toEqual([
					{ speaker_character_id: null, speaker_name: null },
					{ speaker_character_id: 'aria', speaker_name: 'Aria' }
				]);
				expect(
					queryOne<{ n: number }>(restoredDb, "SELECT COUNT(*) AS n FROM chats WHERE title = 'Aria, Bram - duplicate'")
				).toEqual({ n: 1 });
				expect(readV45Rows(restoredDb)).toEqual(beforeV45);

				// ----- Return to the pre-upgrade snapshot in a separate data folder (the old v45 state) -----
				await restoreInto(preUpgrade!.id, restoredV45, backupDir);
				const v45Db = join(restoredV45, 'chungushub.db');
				expect(maxMigration(v45Db)).toBe(45);
				expect(readManifest(preUpgrade!.id)?.schemaVersion).toBe(45);
				expect(
					queryAll<{ version: number }>(v45Db, 'SELECT version FROM _migrations ORDER BY version').map(
						(row) => row.version
					)
				).toEqual(migrations.filter((m) => m.version <= 45).map((m) => m.version));
				expect(tableNames(v45Db)).not.toContain('chat_group_members');
				expect(columns(v45Db, 'chats')).not.toContain('group_mode');
				expect(columns(v45Db, 'chats')).not.toContain('group_rev');
				expect(columns(v45Db, 'messages')).not.toContain('speaker_character_id');
				expect(columns(v45Db, 'messages')).not.toContain('speaker_name');
				expect(readV45Rows(v45Db)).toEqual(beforeV45);
				expect(queryOne<{ n: number }>(v45Db, 'SELECT COUNT(*) AS n FROM chats')).toEqual({ n: 2 });
				expect(queryOne<{ integrity_check: string }>(v45Db, 'PRAGMA integrity_check')).toEqual({
					integrity_check: 'ok'
				});
				process.env.CHUNGUS_DATA_DIR = restoredV45;
				expect(schemaVersionOnDisk()).toBe(45);
				process.env.CHUNGUS_DATA_DIR = liveData;

				// Returning did not touch the migrated live folder or the backup store.
				expect(maxMigration(liveDb)).toBe(LATEST_SCHEMA_VERSION);
				expect(
					queryOne<{ n: number }>(liveDb, 'SELECT COUNT(*) AS n FROM chat_group_members WHERE chat_id = ?', [
						GROUP_CHAT
					])
				).toEqual({ n: 2 });
				expect(existsSync(join(backupDir, 'restore.json'))).toBe(false);
				expect(listSnapshots().snapshots.some((s) => s.id === preUpgrade!.id)).toBe(true);
				expect(listSnapshots().snapshots.some((s) => s.id === groupsSnapshot.id)).toBe(true);
			} finally {
				await server?.stop().catch(() => {});
				if (savedEnv.data === undefined) delete process.env.CHUNGUS_DATA_DIR;
				else process.env.CHUNGUS_DATA_DIR = savedEnv.data;
				if (savedEnv.backup === undefined) delete process.env.CHUNGUS_BACKUP_DIR;
				else process.env.CHUNGUS_BACKUP_DIR = savedEnv.backup;
				for (let attempt = 0; attempt < 10; attempt++) {
					try {
						rmSync(root, { recursive: true, force: true });
						break;
					} catch {
						await Bun.sleep(100);
					}
				}
			}
		},
		60_000
	);
});
