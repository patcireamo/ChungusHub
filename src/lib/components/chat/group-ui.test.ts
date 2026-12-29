/**
 * Source contracts for the group composer, setup panel, steering popovers and speaker
 * dialogs. These are the pieces a headless run cannot render; the scan pins the links and
 * accessible names that would otherwise drift silently between components.
 */
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (name: string): string => readFileSync(join(import.meta.dir, name), 'utf8');

describe('group composer contract', () => {
	test('InputArea reads the message store group API and feeds the prompt meter', () => {
		const source = read('InputArea.svelte');
		for (const token of [
			'messageStore.groupPlan',
			'messageStore.groupChoice',
			'messageStore.roundProgress',
			'messageStore.chooseSpeaker',
			'messageStore.replyNow'
		]) {
			expect(source, `InputArea must read ${token}`).toContain(token);
		}
		for (const field of ['groupNames:', 'speakerName:', 'groupTitle:']) {
			expect(source, `InputArea meter must pass ${field}`).toContain(field);
		}
		expect(source).toContain('steeringTargetForChat(activeChat, steeringSpeakerId)');
		expect(source).toContain('New group chat');
		expect(source).toContain('Send only');
		expect(source).toContain('Manage group');
		expect(source).toContain('aria-live="polite"');
		expect(source).toContain('@media (max-width: 480px)');
	});

	test('InputArea mounts the speaker picker host and opens group management', () => {
		const source = read('InputArea.svelte');
		expect(source).toContain('<GroupSpeakerMenu');
		expect(source).toContain('<GroupSpeakerPickerDialog onManage={openManageGroup}');
		expect(source).toContain('setupChip?.openGroupPanel()');
	});

	test('the speaker menu exposes the agreed actions with accessible names', () => {
		const source = read('GroupSpeakerMenu.svelte');
		expect(source).toContain('role="menu"');
		expect(source).toContain('role="menuitemradio"');
		expect(source).toContain('Round ({roundCount})');
		expect(source).toContain('Reply now');
		expect(source).toContain('aria-label={`Reply now as ${member.label}`}');
		expect(source).toContain('Manage group');
		expect(source).toContain('ArrowDown');
	});

	test('the speaker picker dialog attaches as the groupSpeakerPicker host', () => {
		const source = read('GroupSpeakerPickerDialog.svelte');
		expect(source).toContain('groupSpeakerPicker.attachHost()');
		expect(source).toContain('groupSpeakerPicker.resolve(member.characterId)');
		expect(source).toContain('groupSpeakerPicker.resolveReadd(true)');
		expect(source).toContain('groupSpeakerPicker.resolveReadd(false)');
		expect(source).toContain('Manage group');
	});

	test('command and hotkey Replace asks with the real count and pinned target', () => {
		const source = read('ChatContainer.svelte');
		expect(source).toContain('prepareLastReplace');
		expect(source).toContain('confirmLastReplace');
		expect(source).toContain('plan.needsConfirm');
		expect(source).toContain('<ConfirmDialog');
		expect(source).toContain('open={pendingReplace !== null}');
		expect(source).toContain('destructive');
		expect(source).toContain('holdMs={holdMsForBlast(pendingReplace?.count ?? 0)}');
	});

	test('the missing-speaker notice offers the direct re-add path', () => {
		const source = read('Message.svelte');
		expect(source).toContain('messageStore.readdGroupSpeaker');
		expect(source).toContain('Re-add {missingSpeaker.label}');
		expect(source).toContain('chooseSpeakerForMessage');
		expect(source).toContain('confirmingReplaceSpeaker');
		expect(source).toContain('removal.following > 0');
	});
});

describe('group setup chip contract', () => {
	test('shows mode, ordered cast, member actions and Add character', () => {
		const source = read('ChatSetupChip.svelte');
		expect(source).toContain('openGroupPanel');
		expect(source).toContain("id: 'group'");
		expect(source).toContain('Rotate');
		expect(source).toContain('Manual');
		expect(source).toContain('Add character');
		expect(source).toContain('aria-label={`Remove ${member.label} from the group`}');
		expect(source).toContain('aria-label={`Move ${member.label} up`}');
		expect(source).toContain('aria-label={`Move ${member.label} down`}');
		expect(source).toContain('label={`Mute ${member.label}`}');
		expect(source).toContain('setup-chip-group');
		expect(source).toContain('uiStore.addGroupCharacter');
		expect(source).toContain('chatStore.updateGroup');
	});

	test('lorebook preview follows the next speaker card, never the whole cast', () => {
		const source = read('ChatSetupChip.svelte');
		expect(source).toContain('groupNextSpeakerMember');
		expect(source).toContain('groupMemberBookIds(isGroup ? nextGroupSpeaker : null, memberSheets)');
		expect(source).not.toContain('for (const member of groupMembers)');
	});

	test('the steering popover uses one combined list and no per-member view state', () => {
		const input = read('InputArea.svelte');
		expect(input).toContain('<SteeringPopover bind:this={steeringPopover} />');
		expect(input).not.toContain('steeringExplicitTargetId');
		expect(input).not.toContain('steeringFilterMemberId');
		expect(input).not.toContain('steeringGroupMembers(activeChat)');
		expect(input).not.toContain('onSelectTarget');
		const popover = read('SteeringPopover.svelte');
		expect(popover).toContain('scopedSteeringNotesForChat(steeringStore.notes, chat)');
		expect(popover).toContain('steeringGroupMembers(chat)');
		expect(popover).toContain('bindingLabel(note, members)');
		expect(popover).toContain('scoped.filter((note) => note.enabled && note.text.trim()).length');
		expect(popover).toContain('{activeCount} of {scoped.length} on');
		expect(popover).not.toContain('New notes to');
		expect(popover).not.toContain('Showing {');
		expect(popover).not.toContain('Target: {');
		expect(popover).not.toContain('SteeringMemberPicker');
		expect(popover).not.toContain('steeringScopeSummary');
	});

	test('new and quick notes return to original This chat default without implicit selection', () => {
		const popover = read('SteeringPopover.svelte');
		expect(popover).toContain(
			"return chat ? { scope: 'chat', scopeId: chat.id } : { scope: 'global', scopeId: null };"
		);
		expect(popover).toContain(
			'await steeringStore.create({ text, ...freshScope(), mode: \'once\' });'
		);
		expect(popover).toContain(
			"await steeringStore.create({ text: '', ...freshScope(), mode: 'pinned' });"
		);
		expect(popover).not.toContain('freshScopeNow');
		expect(popover).not.toContain('targetMemberId');
	});

	test('the group Character pill opens the compact member menu and binds only that note', () => {
		const editor = read('SteeringNoteEditor.svelte');
		expect(editor).toContain('noteBoundMemberId(note)');
		expect(editor).toContain('steeringTargetForChat(chat, selectedMemberId)');
		expect(editor).toContain("choice.scope === 'character' && isGroup");
		expect(editor).toContain('onclick={toggleCharacterMenu}');
		expect(editor).toContain('function toggleCharacterMenu()');
		expect(editor).toContain('function chooseCharacter(id: string)');
		expect(editor).toContain(
			"void steeringStore.update(note.id, { scope: 'character', scopeId: id })"
		);
		expect(editor).toContain('<SteeringMemberPicker');
		expect(editor).toContain('anchor={characterPillEl}');
		expect(editor).toContain('selectedId={selectedMemberId}');
		expect(editor).toContain('onclose={closeCharacterMenu}');
		expect(editor).toContain('Character: ${selectedMemberName}');
		expect(editor).not.toContain('member-row');
		expect(editor).not.toContain('scope-summary');
		expect(editor).not.toContain('steeringScopeSummary');
		expect(editor).not.toContain('onSelectMember');
	});

	test('the editor keeps version scoping member-bound and never mutates on menu open', () => {
		const editor = read('SteeringNoteEditor.svelte');
		expect(editor).toContain(
			'const remembered = versions.find((v) => v.id === strandedVersionId);'
		);
		expect(editor).toContain('versions.some((version) => version.id === candidate)');
		expect(editor).toContain('if (!versions.some((version) => version.id === versionId)) return;');
		expect(editor).toContain('strandedVersionId = null');
		expect(editor).toContain("if (event.key !== 'Escape' || !versionListOpen) return;");
		expect(editor).toContain('versionChevronEl?.focus()');
		expect(editor).toContain("if (!isGroup || members.length === 0) return;");
	});

	test('steering surfaces stay opaque, park the assistant and keep Back navigation stable', () => {
		const popover = read('SteeringPopover.svelte');
		expect(popover).toContain('background: var(--color-bg-solid)');
		expect(popover).toContain('backdrop-filter: none');
		expect(popover).toContain('onback={() => (editingId = null)}');
		const input = read('InputArea.svelte');
		expect(input).toMatch(
			/if \(!steeringOpen\) return;\s*untrack\(\(\) => uiStore\.holdComposerPopover\(\)\);/
		);
	});

	test('the compact character menu floats above the pill with portraits, names and keyboard/Esc', () => {
		const picker = read('SteeringMemberPicker.svelte');
		expect(picker).toContain('role="listbox"');
		expect(picker).toContain('role="option"');
		expect(picker).toContain('aria-selected={active}');
		expect(picker).toContain('aria-label="Character"');
		expect(picker).toContain('{member.label}');
		expect(picker).toContain('imageService.thumbnailUrl(member.imageUrl');
		expect(picker).toContain('1.875rem');
		expect(picker).toContain('--menu-row-height: 2.175rem');
		expect(picker).toContain('--menu-row-height: 2.5rem');
		expect(picker).toContain('min-height: var(--menu-row-height)');
		expect(picker).toContain('max-height: var(--menu-available-height, 100dvh)');
		expect(picker).not.toContain('calc(5 * var(--menu-row-height)');
		expect(picker).toContain('window.visualViewport');
		expect(picker).toContain('--menu-available-height: {available}px');
		expect(picker).toContain(
			"placement = spaceAbove >= needed || spaceAbove >= spaceBelow ? 'above' : 'below'"
		);
		expect(picker).toContain("window.visualViewport?.addEventListener('resize', reflow)");
		expect(picker).toContain('use:portalToBody');
		expect(picker).toContain('position: fixed');
		expect(picker).toContain('background: var(--color-bg-solid)');
		expect(picker).toContain('backdrop-filter: none');
		expect(picker).toContain("event.key === 'Escape'");
		expect(picker).toContain('event.stopPropagation()');
		expect(picker).toContain('onclose(true)');
		expect(picker).toContain('options[next]?.focus()');
		expect(picker).not.toContain('Muted');
		expect(picker).not.toContain('This chat');
		expect(picker).not.toContain('footer');

		const labels = readFileSync(
			join(import.meta.dir, '../../utils/steering-labels.ts'),
			'utf8'
		);
		expect(labels).toContain('orderedGroupMembers(chat)');
		expect(labels).toContain('member.label.trim()');
		expect(labels).toContain('members?: readonly SteeringLabelMember[]');
		expect(labels).toContain('stable label beats the library card name');
		expect(labels).not.toContain('steeringScopeSummary');
	});
});
