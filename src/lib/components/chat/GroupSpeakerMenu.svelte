<script lang="ts">
	/**
	 * The composer's "who answers next" panel: one-time speaker choice, a whole round,
	 * and Reply now for one member without sending the draft. Rendered inside the composer
	 * so it stays within the available width on a 320px screen, with its own scrolling list.
	 */
	import Icon from '$lib/components/ui/Icon.svelte';
	import { characterLibraryStore } from '$lib/stores/characterLibrary.svelte';
	import { imageService } from '$lib/services/imageService';
	import { portraitFocusStyle } from '$lib/utils/portrait-focus';
	import type { GroupMember } from '$lib/types/chat';
	import {
		groupMemberProblem,
		groupMemberProblemText,
		roundMemberCount,
		type GroupMemberLookup
	} from '$lib/utils/group-composer';

	interface Props {
		members: GroupMember[];
		/** Current one-time choice: a member id, 'round', or null. */
		choice: string | 'round' | null;
		/** Reply now needs an existing turn to hang the answer under. */
		hasTurns: boolean;
		/** A generation or held review is already in flight. */
		busy: boolean;
		onChoose: (choice: string | null) => void;
		onReplyNow: (characterId: string) => void;
		onManage: () => void;
	}

	let {
		members,
		choice,
		hasTurns,
		busy,
		onChoose,
		onReplyNow,
		onManage
	}: Props = $props();

	let rootEl = $state<HTMLDivElement | null>(null);
	let didFocus = false;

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

	let roundCount = $derived(roundMemberCount(members));
	let selectedMemberId = $derived(choice === 'round' ? null : choice);
	let roundSelected = $derived(choice === 'round');

	function entryFor(characterId: string) {
		return (
			characterLibraryStore.entries.find(
				(entry) => entry.id === characterId && entry.type === 'character'
			) ?? null
		);
	}

	function thumbFor(characterId: string): string | null {
		return imageService.thumbnailUrl(entryFor(characterId)?.identity.imageUrl);
	}

	function focusFor(characterId: string): string {
		return portraitFocusStyle(entryFor(characterId)?.identity.portraitFocus);
	}

	function problemFor(member: GroupMember) {
		return groupMemberProblem(member, lookup);
	}

	function replyBlockReason(member: GroupMember): string | null {
		const problem = problemFor(member);
		if (problem) return groupMemberProblemText(problem, member);
		if (!hasTurns) return 'Reply now needs an existing message in the conversation.';
		if (busy) return 'Wait for the current reply to finish or stop it first.';
		return null;
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		const items = [
			...(rootEl?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])
		];
		if (!items.length) return;
		event.preventDefault();
		event.stopPropagation();
		const current = items.indexOf(document.activeElement as HTMLElement);
		const next =
			event.key === 'ArrowDown'
				? (current + 1 + items.length) % items.length
				: (current - 1 + items.length) % items.length;
		items[next]?.focus();
	}

	$effect(() => {
		if (!rootEl || didFocus) return;
		didFocus = true;
		const selected =
			rootEl.querySelector<HTMLElement>('[aria-checked="true"]') ??
			rootEl.querySelector<HTMLElement>('button:not(:disabled)');
		selected?.focus();
	});

	function selectMember(member: GroupMember) {
		onChoose(selectedMemberId === member.characterId ? null : member.characterId);
	}
</script>

<div
	class="speaker-menu surface-float"
	role="menu"
	tabindex="-1"
	aria-label="Who answers next"
	bind:this={rootEl}
	onkeydown={handleKeydown}
>
	<div class="speaker-head">
		<span class="speaker-title font-ui">Who answers next</span>
		{#if choice}
			<button
				type="button"
				role="menuitem"
				class="speaker-clear font-ui"
				onclick={() => onChoose(null)}
				title="Clear the one-time choice"
			>
				Clear
			</button>
		{/if}
	</div>

	<div class="speaker-list panel-scroll">
		<button
			type="button"
			role="menuitemradio"
			aria-checked={roundSelected}
			class="speaker-row speaker-round"
			class:is-selected={roundSelected}
			disabled={busy || roundCount === 0}
			title={roundCount === 0
				? 'All members are muted'
				: `Let all ${roundCount} non-muted members answer in order`}
			onclick={() => onChoose(roundSelected ? null : 'round')}
		>
			<span class="speaker-check" class:is-visible={roundSelected}>
				<Icon name="check" class="w-3.5 h-3.5" />
			</span>
			<span class="speaker-main">
				<span class="speaker-name">Round ({roundCount})</span>
				<span class="speaker-sub">All non-muted members answer in order</span>
			</span>
		</button>

		<p class="speaker-group font-ui">Members</p>
		{#each members as member (member.characterId)}
			{@const selected = selectedMemberId === member.characterId}
			{@const problem = problemFor(member)}
			{@const replyReason = replyBlockReason(member)}
			{@const thumb = thumbFor(member.characterId)}
			<div class="speaker-member" class:is-selected={selected} class:is-muted={member.muted}>
				<button
					type="button"
					role="menuitemradio"
					aria-checked={selected}
					class="speaker-pick"
					aria-label={`${selected ? 'Clear next speaker' : 'Next speaker'}: ${member.label}${member.muted ? ', muted' : ''}${problem ? `, ${groupMemberProblemText(problem, member)}` : ''}`}
					title={selected ? `Clear ${member.label} as next speaker` : `Make ${member.label} answer next`}
					onclick={() => selectMember(member)}
				>
					<span class="speaker-avatar">
						{#if thumb}
							<img src={thumb} alt="" style={focusFor(member.characterId)} />
						{:else}
							<Icon name="user" class="w-3.5 h-3.5" />
						{/if}
					</span>
					<span class="speaker-main">
						<span class="speaker-name">{member.label}</span>
						<span class="speaker-sub">
							{#if member.muted}<span class="speaker-muted">Muted</span>{/if}
							{#if problem}<span class="speaker-warn">{groupMemberProblemText(problem, member)}</span>{/if}
						</span>
					</span>
					{#if selected}
						<span class="speaker-check is-visible">
							<Icon name="check" class="w-3.5 h-3.5" />
						</span>
					{/if}
				</button>
				<button
					type="button"
					role="menuitem"
					class="speaker-now font-ui"
					aria-label={`Reply now as ${member.label}`}
					title={replyReason ?? `Reply now as ${member.label}, without sending your draft`}
					disabled={replyReason !== null}
					onclick={() => onReplyNow(member.characterId)}
				>
					Reply now
				</button>
			</div>
		{/each}

		{#if members.length === 0}
			<p class="speaker-empty">This group has no members yet. Add a character to let someone answer.</p>
		{:else if roundCount === 0}
			<p class="speaker-note">All members are muted. Send only saves your message; Reply now can still ask one.</p>
		{/if}
	</div>

	<div class="speaker-foot">
		<button type="button" role="menuitem" class="speaker-manage font-ui" onclick={onManage}>
			<Icon name="users" class="w-3.5 h-3.5" />
			Manage group
		</button>
	</div>
</div>

<style>
	.speaker-menu {
		width: 100%;
		max-height: min(24rem, 58dvh);
		padding: 0.45rem;
		display: flex;
		flex-direction: column;
		gap: 0.35rem;
		/* Local opaque surface: chat text and the composer must not bleed through the list. */
		background: var(--color-bg-solid);
		border-color: var(--color-border);
		border-radius: var(--radius-lg);
		box-shadow: var(--shadow-md);
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
	}

	.speaker-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		padding: 0.1rem 0.2rem 0;
	}

	.speaker-title {
		font-size: 0.72rem;
		font-weight: 650;
		color: var(--color-text-primary);
	}

	.speaker-clear {
		padding: 0.1rem 0.25rem;
		border: 0;
		border-radius: var(--radius-sm);
		background: transparent;
		font-size: 0.68rem;
		font-weight: 600;
		color: var(--color-text-muted);
		cursor: pointer;
	}

	.speaker-clear:hover {
		color: var(--color-text-primary);
		background: color-mix(in srgb, var(--color-bg-tertiary) 80%, transparent);
	}

	.speaker-list {
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		display: flex;
		flex-direction: column;
		gap: 0.15rem;
	}

	.speaker-group {
		margin: 0.2rem 0 0;
		padding: 0 0.25rem;
		font-size: 0.62rem;
		font-weight: 650;
		letter-spacing: 0.05em;
		text-transform: uppercase;
		color: var(--color-text-muted);
	}

	.speaker-row,
	.speaker-pick,
	.speaker-now,
	.speaker-manage {
		border: 0;
		background: transparent;
		font: inherit;
		cursor: pointer;
	}

	.speaker-row {
		display: flex;
		align-items: center;
		gap: 0.45rem;
		width: 100%;
		padding: 0.4rem 0.4rem;
		border-radius: var(--radius-md);
		text-align: left;
		color: var(--color-text-secondary);
		transition: background-color 120ms ease, color 120ms ease;
	}

	.speaker-row:hover:not(:disabled),
	.speaker-member:hover {
		background: color-mix(in srgb, var(--color-bg-tertiary) 80%, transparent);
	}

	.speaker-row:disabled,
	.speaker-now:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}

	.speaker-row.is-selected {
		background: color-mix(in srgb, var(--color-accent) 11%, transparent);
	}

	.speaker-check {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 1rem;
		flex-shrink: 0;
		color: var(--color-accent);
		visibility: hidden;
	}

	.speaker-check.is-visible {
		visibility: visible;
	}

	.speaker-main {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 0.05rem;
	}

	.speaker-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-family: var(--font-ui);
		font-size: 0.76rem;
		font-weight: 620;
		color: var(--color-text-primary);
	}

	.speaker-sub {
		display: flex;
		align-items: center;
		gap: 0.35rem;
		min-height: 0;
		overflow: hidden;
		font-family: var(--font-ui);
		font-size: 0.64rem;
		color: var(--color-text-muted);
		white-space: nowrap;
		text-overflow: ellipsis;
	}

	.speaker-muted,
	.speaker-warn {
		color: var(--color-warning);
	}

	.speaker-member {
		display: flex;
		align-items: center;
		gap: 0.2rem;
		border-radius: var(--radius-md);
		transition: background-color 120ms ease;
	}

	.speaker-member.is-selected {
		background: color-mix(in srgb, var(--color-accent) 9%, transparent);
	}

	.speaker-pick {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 0.45rem;
		padding: 0.35rem 0.35rem;
		text-align: left;
		color: var(--color-text-secondary);
	}

	.speaker-avatar {
		display: grid;
		place-items: center;
		width: 1.9rem;
		height: 1.9rem;
		flex-shrink: 0;
		border-radius: 999px;
		overflow: hidden;
		background: var(--color-bg-tertiary);
		color: var(--color-text-muted);
	}

	.speaker-avatar img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.speaker-member.is-muted .speaker-avatar {
		opacity: 0.55;
	}

	.speaker-now {
		flex-shrink: 0;
		height: 1.7rem;
		padding: 0 0.45rem;
		border: 1px solid var(--color-border-raised);
		border-radius: var(--radius-md);
		font-size: 0.66rem;
		font-weight: 600;
		color: var(--color-text-secondary);
		white-space: nowrap;
		transition: background-color 120ms ease, color 120ms ease;
	}

	.speaker-now:hover:not(:disabled) {
		color: var(--color-text-primary);
		background: color-mix(in srgb, var(--color-accent) 12%, transparent);
	}

	.speaker-empty,
	.speaker-note {
		margin: 0;
		padding: 0.35rem 0.4rem;
		font-family: var(--font-ui);
		font-size: 0.68rem;
		line-height: 1.4;
		color: var(--color-text-muted);
	}

	.speaker-foot {
		display: flex;
		align-items: center;
		padding-top: 0.3rem;
		border-top: 1px solid var(--color-border-subtle);
	}

	.speaker-manage {
		display: inline-flex;
		align-items: center;
		gap: 0.3rem;
		padding: 0.15rem 0.25rem;
		border-radius: var(--radius-sm);
		font-size: 0.68rem;
		font-weight: 600;
		color: var(--color-text-muted);
	}

	.speaker-manage:hover {
		color: var(--color-text-primary);
	}

	.speaker-row:focus-visible,
	.speaker-pick:focus-visible,
	.speaker-now:focus-visible,
	.speaker-manage:focus-visible,
	.speaker-clear:focus-visible {
		outline: 2px solid var(--color-accent);
		outline-offset: 1px;
	}

	@media (max-width: 380px) {
		.speaker-menu {
			padding: 0.35rem;
		}

		.speaker-now {
			padding: 0 0.35rem;
			font-size: 0.64rem;
		}
	}
</style>
