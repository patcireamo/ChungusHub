<script lang="ts">
	/**
	 * Compact character menu for a group steering note's Character pill. It floats directly
	 * above the pill and portals to <body> so the popover's scroll panel cannot clip it.
	 * Names and circular portraits only; choosing one binds that note to Character scope.
	 */
	import { tick } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { imageService } from '$lib/services/imageService';
	import { portraitFocusStyle } from '$lib/utils/portrait-focus';
	import type { SteeringMemberChoice } from '$lib/utils/steering-labels';

	interface Props {
		anchor: HTMLElement | null;
		members: SteeringMemberChoice[];
		selectedId: string | null;
		onselect: (id: string) => void;
		onclose: (returnFocus: boolean) => void;
	}

	let { anchor, members, selectedId, onselect, onclose }: Props = $props();

	const GAP = 6;
	const EDGE = 8;
	const MENU_WIDTH = 164;
	let menuEl = $state<HTMLDivElement | null>(null);
	let left = $state(0);
	let top = $state(0);
	let bottom = $state(0);
	let placement = $state<'above' | 'below'>('above');
	let available = $state(240);
	let ready = $state(false);

	function portalToBody(node: HTMLElement) {
		document.body.appendChild(node);
		return { destroy: () => node.remove() };
	}

	function place() {
		if (!anchor || !menuEl) return;
		const vv = window.visualViewport;
		const viewportLeft = vv?.offsetLeft ?? 0;
		const viewportTop = vv?.offsetTop ?? 0;
		const viewportWidth = vv?.width ?? window.innerWidth;
		const viewportHeight = vv?.height ?? window.innerHeight;
		const viewportBottom = viewportTop + viewportHeight;
		const rect = anchor.getBoundingClientRect();
		const width = menuEl.offsetWidth || MENU_WIDTH;
		left = Math.min(
			Math.max(rect.left, viewportLeft + EDGE),
			Math.max(viewportLeft + EDGE, viewportLeft + viewportWidth - width - EDGE)
		);
		const spaceAbove = Math.max(0, rect.top - viewportTop - GAP - EDGE);
		const spaceBelow = Math.max(0, viewportBottom - rect.bottom - GAP - EDGE);
		const needed = menuEl.scrollHeight;
		// Prefer directly above the pill; flip below when above cannot hold the menu and
		// below has more room (anchor near the top, or a short visible viewport).
		placement = spaceAbove >= needed || spaceAbove >= spaceBelow ? 'above' : 'below';
		available = placement === 'above' ? spaceAbove : spaceBelow;
		top = rect.bottom + GAP;
		bottom = window.innerHeight - rect.top + GAP;
		ready = true;
	}

	function optionElements(): HTMLElement[] {
		return Array.from(menuEl?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
	}

	function choose(id: string) {
		onselect(id);
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			onclose(true);
			return;
		}
		if (
			event.key !== 'ArrowDown' &&
			event.key !== 'ArrowUp' &&
			event.key !== 'Home' &&
			event.key !== 'End'
		) {
			return;
		}
		const options = optionElements();
		if (!options.length) return;
		event.preventDefault();
		event.stopPropagation();
		const current = options.indexOf(document.activeElement as HTMLElement);
		const next =
			event.key === 'Home'
				? 0
				: event.key === 'End'
					? options.length - 1
					: event.key === 'ArrowDown'
						? (current + 1 + options.length) % options.length
						: (current - 1 + options.length) % options.length;
		options[next]?.focus();
	}

	$effect(() => {
		place();
		void tick().then(() => {
			const options = optionElements();
			const selected =
				options.find((option) => option.getAttribute('aria-selected') === 'true') ?? options[0];
			selected?.focus();
		});
		const reflow = () => place();
		window.addEventListener('scroll', reflow, true);
		window.addEventListener('resize', reflow);
		window.visualViewport?.addEventListener('resize', reflow);
		window.visualViewport?.addEventListener('scroll', reflow);
		const onDown = (event: PointerEvent) => {
			const target = event.target as Node;
			if (menuEl?.contains(target) || anchor?.contains(target)) return;
			onclose(false);
		};
		document.addEventListener('pointerdown', onDown, true);
		return () => {
			window.removeEventListener('scroll', reflow, true);
			window.removeEventListener('resize', reflow);
			window.visualViewport?.removeEventListener('resize', reflow);
			window.visualViewport?.removeEventListener('scroll', reflow);
			document.removeEventListener('pointerdown', onDown, true);
		};
	});
</script>

<div
	class="character-menu"
	role="listbox"
	aria-label="Character"
	bind:this={menuEl}
	use:portalToBody
	style="left: {left}px; {placement === 'above' ? `bottom: ${bottom}px;` : `top: ${top}px;`} --menu-available-height: {available}px; visibility: {ready
		? 'visible'
		: 'hidden'};"
>
	{#each members as member (member.id)}
		{@const thumb = imageService.thumbnailUrl(member.imageUrl ?? undefined)}
		{@const active = member.id === selectedId}
		<button
			type="button"
			role="option"
			aria-selected={active}
			class="character-opt"
			class:character-opt--on={active}
			title={member.label}
			onclick={() => choose(member.id)}
			onkeydown={handleKeydown}
		>
			<span class="character-avatar" aria-hidden="true">
				{#if thumb}
					<img src={thumb} alt="" style={portraitFocusStyle(member.portraitFocus)} />
				{:else}
					<Icon name="user" class="w-4 h-4" />
				{/if}
			</span>
			<span class="character-name">{member.label}</span>
			{#if active}
				<Icon name="check" class="w-3 h-3 shrink-0" />
			{/if}
		</button>
	{/each}
</div>

<style>
	.character-menu {
		--menu-row-height: 2.175rem;
		position: fixed;
		z-index: 1100;
		width: min(10.25rem, calc(100vw - 1rem));
		padding: 0.2rem;
		display: flex;
		flex-direction: column;
		gap: 1px;
		/* Follow the actual content; scroll only when the available viewport space above
		   (or below after a flip) cannot hold it. */
		max-height: var(--menu-available-height, 100dvh);
		overflow-y: auto;
		overscroll-behavior: contain;
		/* Opaque themed panel: overlays the editor textarea, never bleeds through. */
		background: var(--color-bg-solid);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		box-shadow: var(--shadow-md);
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
	}

	.character-opt {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		width: 100%;
		min-height: var(--menu-row-height);
		padding: 0.15rem 0.35rem;
		border: 0;
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--color-text-secondary);
		font-family: var(--font-ui);
		font-size: 0.74rem;
		font-weight: 600;
		text-align: left;
		cursor: pointer;
	}

	.character-opt:hover,
	.character-opt:focus-visible {
		background: color-mix(in srgb, var(--color-bg-tertiary) 75%, transparent);
		color: var(--color-text-primary);
	}

	.character-opt:focus-visible {
		outline: 2px solid var(--color-accent);
		outline-offset: -2px;
	}

	.character-opt--on {
		color: var(--color-accent);
	}

	.character-avatar {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: none;
		width: 1.875rem;
		height: 1.875rem;
		overflow: hidden;
		border-radius: var(--radius-full);
		background: color-mix(in srgb, var(--color-bg-secondary) 80%, transparent);
		color: var(--color-text-muted);
	}

	.character-avatar img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.character-name {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	@media (pointer: coarse) {
		.character-menu {
			--menu-row-height: 2.5rem;
		}
	}
</style>
