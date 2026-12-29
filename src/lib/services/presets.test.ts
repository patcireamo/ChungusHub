/**
 * Renaming a preset, the one lifecycle verb that edits a preset in place. Run with `bun test`.
 *
 * `$state` is shimmed alone because it is the only rune the service uses, so a service that grows
 * another fails here loudly. The transport stub spreads the real module and is put back afterwards:
 * Bun's module registry is shared by every file in the run.
 */
import { describe, test, expect, afterAll, mock } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

(globalThis as unknown as { $state: unknown }).$state = <T>(value?: T): T | undefined => value;

/** The last body each preset file and each draft file was written with, by endpoint. */
const written = new Map<string, Record<string, unknown>>();
let serverPresets: { presets: unknown[]; drafts: unknown[] } = { presets: [], drafts: [] };
const serverSettings = new Map<string, string>();

const realTransport = { ...(await import('$lib/services/transport')) };

afterAll(() => {
	mock.module('$lib/services/transport', () => realTransport);
});

mock.module('$lib/services/transport', () => ({
	...realTransport,
	getClientId: () => 'test-client',
	apiGet: async () => structuredClone(serverPresets),
	apiSend: async (path: string, method: string, body?: Record<string, unknown>) => {
		if (method === 'PUT') written.set(path, structuredClone(body ?? {}));
		return {};
	},
	dbRpc: async (method: string, args: unknown[]) => {
		if (method === 'getSetting') return serverSettings.get(String(args[0])) ?? null;
		if (method === 'setSetting') {
			serverSettings.set(String(args[0]), String(args[1]));
			return null;
		}
		return null;
	}
}));

const { presetService, clonePreset } = await import('./presets.svelte');

describe('renaming a preset', () => {
	test('lands on the saved file under the same id and opens no draft', async () => {
		const preset = await presetService.createPreset('Rename Probe Alpha');
		const version = presetService.getContentVersion();

		await presetService.renamePreset(preset.id, '  Renamed Alpha  ');

		expect(presetService.getCommitted(preset.id)?.name).toBe('Renamed Alpha');
		expect(written.get(`/api/presets/${preset.id}`)?.name).toBe('Renamed Alpha');
		expect(presetService.hasDraft(preset.id)).toBe(false);
		// An open Prompt Builder re-clones on this tick, or its next edit writes the old name back.
		expect(presetService.getContentVersion()).toBe(version + 1);
		await presetService.deletePreset(preset.id);
	});

	test('carries an open draft across without saving or dropping its edits', async () => {
		const preset = await presetService.createPreset('Rename Probe Beta');
		const item = { id: crypto.randomUUID(), name: 'Main', role: 'system' as const, content: 'Unsaved text', enabled: true };
		await presetService.saveDraft({ ...clonePreset(presetService.getCommitted(preset.id)!), items: [item] });

		await presetService.renamePreset(preset.id, 'Renamed Beta');

		expect(presetService.hasDraft(preset.id)).toBe(true);
		expect(presetService.getEffective(preset.id)?.name).toBe('Renamed Beta');
		expect(presetService.getEffective(preset.id)?.items.map((i) => i.content)).toEqual(['Unsaved text']);
		expect(presetService.getCommitted(preset.id)?.items).toEqual([]);
		expect(written.get(`/api/presets/${preset.id}/draft`)?.name).toBe('Renamed Beta');
		// Discard hands back the saved preset, which already wears the new name.
		await presetService.discardDraft(preset.id);
		expect(presetService.getEffective(preset.id)?.name).toBe('Renamed Beta');
		await presetService.deletePreset(preset.id);
	});

	test("treats its own name in another case as free and another preset's as taken", async () => {
		const own = await presetService.createPreset('Rename Probe Gamma');
		const other = await presetService.createPreset('Rename Probe Delta');

		expect(presetService.isNameTaken('rename probe GAMMA', own.id)).toBe(false);
		expect(presetService.isNameTaken('rename probe delta', own.id)).toBe(true);
		await presetService.deletePreset(own.id);
		await presetService.deletePreset(other.id);
	});
});

describe('bundled Standard Chungus defaults', () => {
	test('a fresh default set includes Standard Chungus Group while Standard Chungus stays the app active preset', async () => {
		const readDefault = (name: string) =>
			JSON.parse(readFileSync(join(process.cwd(), 'defaults', 'presets', name), 'utf8'));
		const standard = readDefault('standard_chungus.json');
		const group = readDefault('standard_chungus_group.json');

		expect(group.name).toBe('Standard Chungus Group');
		expect(group.meta.author).toBe('ChungusHub');
		expect(group.meta.author).not.toBe(standard.meta.author);
		expect(group.meta.description).toContain('Based on Standard Chungus by Patcireamo');
		expect(group.controls.map((control: { macro: string }) => control.macro)).toEqual(
			standard.controls.map((control: { macro: string }) => control.macro)
		);
		expect(group.bundles.map((bundle: { id: string }) => bundle.id)).toEqual(
			standard.bundles.map((bundle: { id: string }) => bundle.id)
		);

		serverPresets = {
			presets: [
				{ id: 'standard_chungus', ...standard },
				{ id: 'standard_chungus_group', ...group }
			],
			drafts: []
		};
		serverSettings.clear();

		await presetService.restoreDefaults();

		expect(presetService.getActivePresetId()).toBe('standard_chungus');
		expect(serverSettings.get('activePresetId')).toBe('standard_chungus');
		expect(presetService.getAllPresets().map((preset) => preset.id)).toEqual([
			'standard_chungus',
			'standard_chungus_group'
		]);
		expect(presetService.getEffective('standard_chungus_group')?.name).toBe(
			'Standard Chungus Group'
		);
	});

	test('a renamed group default never becomes the automatic global fallback while a non-group preset exists', async () => {
		const standard = JSON.parse(
			readFileSync(join(process.cwd(), 'defaults', 'presets', 'standard_chungus.json'), 'utf8')
		);
		const group = {
			...JSON.parse(
				readFileSync(
					join(process.cwd(), 'defaults', 'presets', 'standard_chungus_group.json'),
					'utf8'
				)
			),
			name: 'AAA Group'
		};
		serverPresets = {
			presets: [
				{ id: 'standard_chungus_group', ...group },
				{ id: 'standard_chungus', ...standard },
				{ id: 'custom-zeta', name: 'Zeta', items: [], controls: [] }
			],
			drafts: []
		};
		serverSettings.clear();

		await presetService.restoreDefaults();
		expect(presetService.getActivePresetId()).toBe('standard_chungus');
		expect(presetService.getActiveEffectivePreset()?.id).toBe('standard_chungus');

		// An invalid stored selection still skips the group template when another exists.
		serverSettings.set('activePresetId', 'gone');
		await presetService.syncReload();
		expect(presetService.getActivePresetId()).toBe('standard_chungus');
		expect(presetService.getActiveEffectivePreset()?.id).toBe('standard_chungus');
	});

	test('a missing original with an invalid selection still chooses the non-group custom option', async () => {
		const group = {
			...JSON.parse(
				readFileSync(
					join(process.cwd(), 'defaults', 'presets', 'standard_chungus_group.json'),
					'utf8'
				)
			),
			name: 'AAA Group'
		};
		serverPresets = {
			presets: [
				{ id: 'standard_chungus_group', ...group },
				{ id: 'custom-zeta', name: 'Zeta', items: [], controls: [] }
			],
			drafts: []
		};
		serverSettings.clear();

		await presetService.restoreDefaults();
		expect(presetService.getActivePresetId()).toBe('custom-zeta');
		expect(presetService.getActiveEffectivePreset()?.id).toBe('custom-zeta');

		serverSettings.set('activePresetId', 'gone');
		await presetService.syncReload();
		expect(presetService.getActivePresetId()).toBe('custom-zeta');
	});

	test('a deliberate explicit group selection is preserved through reload', async () => {
		const standard = JSON.parse(
			readFileSync(join(process.cwd(), 'defaults', 'presets', 'standard_chungus.json'), 'utf8')
		);
		const group = JSON.parse(
			readFileSync(
				join(process.cwd(), 'defaults', 'presets', 'standard_chungus_group.json'),
				'utf8'
			)
		);
		serverPresets = {
			presets: [
				{ id: 'standard_chungus', ...standard },
				{ id: 'standard_chungus_group', ...group }
			],
			drafts: []
		};
		serverSettings.clear();

		await presetService.restoreDefaults();
		await presetService.activatePreset('standard_chungus_group');
		expect(presetService.getActivePresetId()).toBe('standard_chungus_group');
		expect(presetService.getActiveEffectivePreset()?.id).toBe('standard_chungus_group');

		await presetService.syncReload();
		expect(presetService.getActivePresetId()).toBe('standard_chungus_group');
		expect(presetService.getActiveEffectivePreset()?.id).toBe('standard_chungus_group');
	});
});
