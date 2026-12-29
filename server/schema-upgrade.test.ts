/**
 * What a migration is allowed to do to a database that already holds someone's stories.
 *
 * Restoring an old snapshot is not a special path, it is the upgrade path a user who did not
 * open the app all year would take anyway: the app finds an older `_migrations` and runs
 * whatever is missing. That only stays safe while migrations are structure, so the one that
 * rewrites rows has to be a decision made here rather than something discovered later.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { Database } from 'bun:sqlite';

import { MIGRATIONS_FOR_TESTS } from './db';

/**
 * The migrations that deliberately rewrite rows. Every entry must be idempotent, must narrow
 * itself with a WHERE to the rows that actually need it, and must be able to state what it
 * would cost if it ran twice.
 */
const DATA_MIGRATIONS: string[] = ['44: backfill_chat_default_version'];

describe('migrations', () => {
	test('a migration only moves data when it was decided here', () => {
		const movers = MIGRATIONS_FOR_TESTS.filter((m) =>
			/\b(UPDATE\s+\w+\s+SET|INSERT\s+INTO|DELETE\s+FROM)\b/i.test(m.sql)
		).map((m) => `${m.version}: ${m.name}`);
		expect(movers).toEqual(DATA_MIGRATIONS);
	});
});

/**
 * The one data migration, driven against real rows in the shape they sit on disk.
 *
 * It runs the schema up to the migration under test, seeds the rows an install would be
 * carrying, and then applies that migration by hand, which is what lets the same statement be
 * run a second time: re-firing is the failure this whole class of change is guarded against,
 * and it cannot be tested through the boot path, where `_migrations` makes a second run
 * impossible by construction.
 */
const BACKFILL = MIGRATIONS_FOR_TESTS.find((m) => m.version === 44)!;

let db: Database;

/** The stored payload as `libraryPayload` writes it: identity + data, and each pointer only
 *  when set, which is why an entry from before these fields simply has no key for them. */
function entry(id: string, type: 'character' | 'persona', payload: Record<string, unknown>): void {
	db.run('INSERT INTO character_library (id, type, data_json, is_favorite, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 1)', [
		id,
		type,
		JSON.stringify({ identity: { name: id }, data: { traits: {} }, ...payload })
	]);
}

/** An entry whose stored payload is not JSON at all. The library read fails loud on this
 *  row; the migration's job is to leave it exactly as it found it. */
function tornEntry(id: string): void {
	db.run('INSERT INTO character_library (id, type, data_json, is_favorite, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 1)', [
		id,
		'character',
		'{not json'
	]);
}

function version(id: string, entryId: string): void {
	db.run('INSERT INTO character_versions (id, entry_id, name, data_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)', [
		id,
		entryId,
		id,
		'{}'
	]);
}

const raw = (id: string): string =>
	(db.query('SELECT data_json FROM character_library WHERE id = ?').get(id) as { data_json: string }).data_json;

const defaultVersionOf = (id: string): unknown => JSON.parse(raw(id)).defaultVersionId;

function runBackfill(): void {
	db.exec(BACKFILL.sql);
}

beforeEach(() => {
	db = new Database(':memory:');
	for (const migration of [...MIGRATIONS_FOR_TESTS].sort((a, b) => a.version - b.version)) {
		if (migration.version >= BACKFILL.version) continue;
		db.exec(migration.sql);
	}
});

afterEach(() => db.close());

describe('44: the chat-default version backfill', () => {
	test('a character that was being played on a fork keeps being played on it', () => {
		// The whole point. Before the seed existed the pin came off `activeVersionId`, so this
		// reader has been getting "Pirate" for months; the seed alone would hand them the
		// first variant ever made and say nothing.
		entry('aria', 'character', { activeVersionId: 'pirate' });
		version('original', 'aria');
		version('pirate', 'aria');

		runBackfill();

		expect(defaultVersionOf('aria')).toBe('pirate');
	});

	test('a row that already names a default is not touched', () => {
		entry('aria', 'character', { activeVersionId: 'pirate', defaultVersionId: 'original' });
		version('original', 'aria');
		version('pirate', 'aria');
		const before = raw('aria');

		runBackfill();

		expect(raw('aria')).toBe(before);
	});

	test('an unversioned character is left byte for byte alone', () => {
		// Nothing to pin: the entry stores exactly what it stored before any of these fields
		// existed, and it has to go on doing that.
		entry('solo', 'character', {});
		const before = raw('solo');

		runBackfill();

		expect(raw('solo')).toBe(before);
	});

	test('an active pointer naming a version that is gone is not revived', () => {
		// Writing that id in would make a default nothing resolves; the seed's own fallback to
		// the first variant is the truer answer.
		entry('aria', 'character', { activeVersionId: 'deleted-one' });
		version('original', 'aria');
		const before = raw('aria');

		runBackfill();

		expect(raw('aria')).toBe(before);
	});

	test('a version belonging to another character does not qualify', () => {
		entry('aria', 'character', { activeVersionId: 'someone-elses' });
		entry('bram', 'character', {});
		version('original', 'aria');
		version('someone-elses', 'bram');
		const before = raw('aria');

		runBackfill();

		expect(raw('aria')).toBe(before);
	});

	test('a persona is never touched', () => {
		entry('reader', 'persona', { activeVersionId: 'pirate' });
		const before = raw('reader');

		runBackfill();

		expect(raw('reader')).toBe(before);
	});

	test('a payload it cannot parse is left alone instead of failing the upgrade', () => {
		// A torn row must not take the boot down with it: json_extract raises on malformed
		// JSON, and the guards are what keep that raise out of the migration.
		tornEntry('torn');
		entry('aria', 'character', { activeVersionId: 'pirate' });
		version('pirate', 'aria');

		expect(() => runBackfill()).not.toThrow();

		expect(raw('torn')).toBe('{not json');
		expect(defaultVersionOf('aria')).toBe('pirate');
	});

	test('running it twice changes nothing the second time', () => {
		entry('aria', 'character', { activeVersionId: 'pirate' });
		entry('solo', 'character', {});
		entry('kept', 'character', { activeVersionId: 'pirate2', defaultVersionId: 'original2' });
		tornEntry('torn');
		version('original', 'aria');
		version('pirate', 'aria');
		version('original2', 'kept');
		version('pirate2', 'kept');

		runBackfill();
		const afterFirst = ['aria', 'solo', 'kept', 'torn'].map(raw);

		runBackfill();

		expect(['aria', 'solo', 'kept', 'torn'].map(raw)).toEqual(afterFirst);
	});
});

describe('45: connection headers', () => {
	test('an existing connection keeps its key and URL, and reads as sending no headers', () => {
		const up = new Database(':memory:');
		for (const m of [...MIGRATIONS_FOR_TESTS].sort((a, b) => a.version - b.version)) {
			if (m.version < 45) up.exec(m.sql);
		}
		up.run(
			"INSERT INTO connection_credentials (connection_id, provider, api_key_encrypted, base_url, updated_at) VALUES ('c1', 'openai-compatible', 'sk-1', 'http://gw.local/v1', 7)"
		);
		const before = up.query('SELECT * FROM connection_credentials').get();

		up.exec(MIGRATIONS_FOR_TESTS.find((m) => m.version === 45)!.sql);

		// prepare(), not query(): query() caches the statement, column list included, from before the ALTER.
		expect(up.prepare('SELECT * FROM connection_credentials').get()).toEqual({ ...(before as object), extra_headers: null });
		up.close();
	});
});

describe('46: group chats', () => {
	const GROUPS = MIGRATIONS_FOR_TESTS.find((m) => m.version === 46)!;

	/** A clean v45 database in the shape a 1.1.1 install leaves on disk. */
	function schemaThrough45(): void {
		db.close();
		db = new Database(':memory:');
		db.exec('PRAGMA foreign_keys = ON');
		for (const m of [...MIGRATIONS_FOR_TESTS].sort((a, b) => a.version - b.version)) {
			if (m.version > 45) break;
			db.exec(m.sql);
		}
	}

	test('an existing single chat and its messages come through unchanged', () => {
		schemaThrough45();
		entry('aria', 'character', { defaultVersionId: 'aria-v1' });
		version('aria-v1', 'aria');
		db.run(
			`INSERT INTO chats (id, title, created_at, updated_at, root_message_id, active_leaf_id, settings_json,
			 character_id, canon_leaf_id, character_version_id, feature_state, is_favorite, seeded_greetings, messages_rev)
			 VALUES ('single', 'Old story', 100, 200, 'm-user', 'm-reply', '{"model":"x"}',
			 'aria', 'm-user', 'aria-v1', '{"persona":"p1"}', 1, '["Hello"]', 3)`
		);
		db.run(
			`INSERT INTO messages (id, chat_id, parent_id, role, content, persona_id, created_at, sibling_index, rev)
			 VALUES ('m-user', 'single', NULL, 'user', 'Hi', 'p1', 110, 0, 1)`
		);
		db.run(
			`INSERT INTO messages (id, chat_id, parent_id, role, content, created_at, sibling_index, rev)
			 VALUES ('m-reply', 'single', 'm-user', 'assistant', 'Hello', 120, 0, 2)`
		);
		const chatColumns =
			'id, title, created_at, updated_at, root_message_id, active_leaf_id, settings_json, character_id, ' +
			'canon_leaf_id, character_version_id, feature_state, is_favorite, seeded_greetings, messages_rev';
		const messageColumns = 'id, chat_id, parent_id, role, content, persona_id, created_at, sibling_index, rev';
		const chatBefore = db.query(`SELECT ${chatColumns} FROM chats WHERE id = 'single'`).get();
		const messagesBefore = db.query(`SELECT ${messageColumns} FROM messages WHERE chat_id = 'single' ORDER BY id`).all();

		db.exec(GROUPS.sql);

		expect(db.query(`SELECT ${chatColumns} FROM chats WHERE id = 'single'`).get()).toEqual(chatBefore);
		expect(db.query(`SELECT ${messageColumns} FROM messages WHERE chat_id = 'single' ORDER BY id`).all()).toEqual(messagesBefore);
		expect(db.query("SELECT group_mode, group_rev FROM chats WHERE id = 'single'").get()).toEqual({
			group_mode: null,
			group_rev: 0
		});
		expect(
			db.query("SELECT speaker_character_id, speaker_name FROM messages WHERE chat_id = 'single' ORDER BY id").all()
		).toEqual([
			{ speaker_character_id: null, speaker_name: null },
			{ speaker_character_id: null, speaker_name: null }
		]);

		const chatInfo = db.query('PRAGMA table_info(chats)').all() as { name: string; notnull: number }[];
		expect(chatInfo.find((c) => c.name === 'group_mode')?.notnull).toBe(0);
		expect(chatInfo.find((c) => c.name === 'group_rev')?.notnull).toBe(1);
		const messageInfo = db.query('PRAGMA table_info(messages)').all() as { name: string; notnull: number }[];
		expect(messageInfo.find((c) => c.name === 'speaker_character_id')?.notnull).toBe(0);
		expect(messageInfo.find((c) => c.name === 'speaker_name')?.notnull).toBe(0);
		expect((db.query('PRAGMA table_info(chat_group_members)').all() as { name: string }[]).map((c) => c.name)).toEqual([
			'chat_id',
			'character_id',
			'character_version_id',
			'position',
			'muted',
			'label'
		]);
		// Only the two allowed group modes pass the column's own guard.
		expect(() => db.run("UPDATE chats SET group_mode = 'other' WHERE id = 'single'")).toThrow();
	});

	test('members cascade with their chat, stay unique per chat, and outlive a deleted card in history', () => {
		schemaThrough45();
		entry('aria', 'character', {});
		db.exec(GROUPS.sql);
		db.run(
			"INSERT INTO chats (id, title, created_at, updated_at, group_mode, group_rev) VALUES ('g1', 'Group', 1, 1, 'rotate', 1)"
		);
		db.run(
			"INSERT INTO chat_group_members (chat_id, character_id, character_version_id, position, muted, label) VALUES ('g1', 'aria', 'aria-v1', 0, 0, 'Aria')"
		);
		expect(() =>
			db.run(
				"INSERT INTO chat_group_members (chat_id, character_id, character_version_id, position, muted, label) VALUES ('g1', 'aria', NULL, 1, 0, 'Aria')"
			)
		).toThrow();
		expect(() =>
			db.run(
				"INSERT INTO chat_group_members (chat_id, character_id, character_version_id, position, muted, label) VALUES ('g1', 'bram', NULL, 0, 0, 'Bram')"
			)
		).toThrow();

		db.run(
			`INSERT INTO messages (id, chat_id, role, content, created_at, sibling_index, speaker_character_id, speaker_name)
			 VALUES ('m-aria', 'g1', 'assistant', 'I have it.', 2, 0, 'aria', 'Aria')`
		);
		db.run("DELETE FROM character_library WHERE id = 'aria'");
		expect(
			db.query("SELECT speaker_character_id, speaker_name FROM messages WHERE id = 'm-aria'").get()
		).toEqual({ speaker_character_id: 'aria', speaker_name: 'Aria' });

		db.run("DELETE FROM chats WHERE id = 'g1'");
		expect(db.query("SELECT COUNT(*) AS n FROM chat_group_members WHERE chat_id = 'g1'").get()).toEqual({ n: 0 });
	});
});
