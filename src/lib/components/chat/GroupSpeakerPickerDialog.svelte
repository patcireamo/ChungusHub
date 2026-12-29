<script lang="ts">
	/**
	 * The one host for groupSpeakerPicker: opening scenes, manual bot-message inserts and
	 * Generate on a user turn ask it which group member acts. Mounted beside the composer
	 * so every such action has a rendered picker instead of failing with no host.
	 */
	import Dialog from '$lib/components/ui/Dialog.svelte';
	import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
	import Button from '$lib/components/ui/Button.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { groupSpeakerPicker } from '$lib/stores/groupSpeakerPicker.svelte';
	import { characterLibraryStore } from '$lib/stores/characterLibrary.svelte';
	import { imageService } from '$lib/services/imageService';
	import { portraitFocusStyle } from '$lib/utils/portrait-focus';
	import {
		groupMemberProblem,
		groupMemberProblemText,
		type GroupMemberLookup
	} from '$lib/utils/group-composer';

	interface Props {
		onManage?: () => void;
	}

	let { onManage }: Props = $props();

	$effect(() => groupSpeakerPicker.attachHost());

	let request = $derived(groupSpeakerPicker.pending);
	let readdRequest = $derived(groupSpeakerPicker.readdPending);

	const lookup: GroupMemberLookup = {
		hasCharacter: (characterId) =>
			characterLibraryStore.entries.some(
				(entry) => entry.id === characterId && entry.type === 'character'
			),
		versionsOf: (characterId) => characterLibraryStore.versionsFor(characterId).map((v) => v.id),
		hasVersion: (characterId, versionId) => {
			const version = characterLibraryStore.getVersion(versionId);
			return !!version && version.entryId === characterId;
		}
	};

	let title = $derived.by(() => {
		switch (request?.purpose) {
			case 'opening':
				return 'Who writes the opening scene?';
			case 'manual':
				return 'Who wrote this message?';
			case 'generate':
				return 'Who answers?';
			default:
				return '';
		}
	});

	let lede = $derived.by(() => {
		switch (request?.purpose) {
			case 'opening':
				return 'Choose the character that should write the opening scene.';
			case 'manual':
				return 'Choose the character credited for this message. No model is called.';
			case 'generate':
				return 'Choose which character should reply to this turn.';
			default:
				return '';
		}
	});

	function thumbFor(characterId: string): string | null {
		const entry = characterLibraryStore.entries.find(
			(candidate) => candidate.id === characterId && candidate.type === 'character'
		);
		return imageService.thumbnailUrl(entry?.identity.imageUrl);
	}

	function focusFor(characterId: string): string {
		const entry = characterLibraryStore.entries.find(
			(candidate) => candidate.id === characterId && candidate.type === 'character'
		);
		return portraitFocusStyle(entry?.identity.portraitFocus);
	}

	let hasIssue = $derived(
		!!request &&
			(request.members.length === 0 ||
				request.members.some((member) => groupMemberProblem(member, lookup) !== null))
	);
</script>

<Dialog
	open={!!request}
	onClose={() => groupSpeakerPicker.cancel()}
	{title}
	size="sm"
>
	{#if request}
		<p class="lede font-ui">{lede}</p>
		<div class="pick-list" role="group" aria-label="Group members">
			{#each request.members as member (member.characterId)}
				{@const problem = groupMemberProblem(member, lookup)}
				{@const thumb = thumbFor(member.characterId)}
				<button
					type="button"
					class="pick-row"
					disabled={problem !== null}
					title={problem ? `${groupMemberProblemText(problem, member)} Open Manage group to repair the cast.` : `Choose ${member.label}`}
					onclick={() => groupSpeakerPicker.resolve(member.characterId)}
				>
					<span class="pick-avatar" class:is-muted={member.muted}>
						{#if thumb}
							<img src={thumb} alt="" loading="lazy" style={focusFor(member.characterId)} />
						{:else}
							<Icon name="user" class="w-4 h-4" />
						{/if}
					</span>
					<span class="pick-main">
						<span class="pick-name">{member.label}</span>
						{#if member.muted}
							<span class="pick-note">Muted</span>
						{/if}
						{#if problem}
							<span class="pick-note pick-note-warn">{groupMemberProblemText(problem, member)}</span>
						{/if}
					</span>
				</button>
			{/each}
			{#if request.members.length === 0}
				<p class="empty-wrap font-ui">This group has no members yet. Open Manage group to add some.</p>
			{/if}
		</div>
		<div class="dialog-foot">
			{#if hasIssue && onManage}
				<Button
					variant="ghost"
					size="sm"
					onclick={() => {
						groupSpeakerPicker.cancel();
						onManage();
					}}
				>
					Manage group
				</Button>
			{/if}
			<Button variant="ghost" size="sm" onclick={() => groupSpeakerPicker.cancel()}>Cancel</Button>
		</div>
	{/if}
</Dialog>

<ConfirmDialog
	open={!!readdRequest}
	title={readdRequest ? `Re-add ${readdRequest.label}?` : 'Re-add speaker?'}
	message={readdRequest
		? `${readdRequest.label} is no longer in this group. Re-add them and continue with the original speaker?`
		: ''}
	confirmLabel={readdRequest ? `Re-add ${readdRequest.label}` : 'Re-add'}
	onConfirm={() => groupSpeakerPicker.resolveReadd(true)}
	onCancel={() => groupSpeakerPicker.resolveReadd(false)}
/>

<style>
	.lede {
		margin: 0 0 0.75rem;
		font-size: 0.82rem;
		line-height: 1.45;
		color: var(--color-text-secondary);
	}

	.pick-list {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		max-height: min(22rem, 52dvh);
		overflow-y: auto;
		overscroll-behavior: contain;
	}

	.pick-row {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		width: 100%;
		padding: 0.5rem 0.55rem;
		border: 1px solid transparent;
		border-radius: var(--radius-md);
		background: transparent;
		text-align: left;
		cursor: pointer;
		transition: background-color 120ms ease, border-color 120ms ease;
	}

	.pick-row:hover:not(:disabled) {
		background: var(--color-bg-tertiary);
		border-color: color-mix(in srgb, var(--color-accent) 35%, transparent);
	}

	.pick-row:disabled {
		opacity: 0.55;
		cursor: not-allowed;
	}

	.pick-row:focus-visible {
		outline: 2px solid var(--color-accent);
		outline-offset: 1px;
	}

	.pick-avatar {
		display: grid;
		place-items: center;
		width: 2rem;
		height: 2rem;
		flex-shrink: 0;
		border-radius: 999px;
		overflow: hidden;
		background: var(--color-bg-tertiary);
		color: var(--color-text-muted);
	}

	.pick-avatar.is-muted {
		opacity: 0.55;
	}

	.pick-avatar img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.pick-main {
		display: flex;
		flex-direction: column;
		gap: 0.05rem;
		min-width: 0;
	}

	.pick-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-family: var(--font-ui);
		font-size: 0.84rem;
		font-weight: 620;
		color: var(--color-text-primary);
	}

	.pick-note {
		font-family: var(--font-ui);
		font-size: 0.68rem;
		color: var(--color-text-muted);
	}

	.pick-note-warn {
		color: var(--color-warning);
	}

	.empty-wrap {
		margin: 0;
		padding: 0.5rem 0.25rem;
		font-size: 0.78rem;
		color: var(--color-text-muted);
	}

	.dialog-foot {
		display: flex;
		justify-content: flex-end;
		flex-wrap: wrap;
		gap: 0.35rem;
		margin-top: 0.75rem;
	}

	@media (max-width: 380px) {
		.lede {
			font-size: 0.78rem;
		}
	}
</style>
