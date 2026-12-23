<script lang="ts">
	import { Check } from '@lucide/svelte';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import { useSidebar } from '@ui-kit/core/sidebar';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import { mergeProps } from 'bits-ui';
	import { tick, untrack } from 'svelte';
	import { currentOf, REST_MS, type PageNavLeaf } from './nav-config.ts';
	import PageNav from './page-nav.svelte';

	// The halves of the product. With the sidebar open they are two rows side by side; as icons, one button, a stack with
	// the half the reader is in on top and the other a card behind it, so the icons under it are the open object's alone.
	// Pressed, it offers each half by its icon, its name and what is done there; the one chosen is then the one on top.
	// Each is a link, so a modifier or the middle button opens it in a tab of its own.
	let {
		pathname = '',
		items,
		label,
	}: { pathname?: string; items: PageNavLeaf[]; label: string } = $props();

	const sidebar = useSidebar();

	/** Whether the menu is open. The sidebar opening or collapsing shuts it: the button it hangs from goes. */
	let open = $derived.by(() => {
		void sidebar.state;
		return false;
	});

	let forms = $state<HTMLElement>();
	let menu = $state<HTMLElement | null>(null);
	// The keyboard opens and collapses the sidebar from anywhere in it: the form of the halves that goes hands the focus
	// to the one that comes, the half the reader is in where there are two.
	$effect.pre(() => {
		void sidebar.state;
		const from = document.activeElement;
		if (!untrack(() => forms?.contains(from) || menu?.contains(from))) return;
		void tick().then(() => {
			const shown = [...(forms?.querySelectorAll<HTMLElement>('a, button') ?? [])].filter((el) =>
				el.checkVisibility(),
			);
			(shown.find((el) => el.ariaCurrent !== null) ?? shown[0])?.focus();
		});
	});

	/** Enter with a modifier asks a link for a tab or a window of its own: the menu's own answer to the key presses the
	 *  item without it. */
	function keyed(e: KeyboardEvent & { currentTarget: HTMLAnchorElement }): void {
		const { ctrlKey, metaKey, shiftKey } = e;
		if (e.key !== 'Enter' || !(ctrlKey || metaKey || shiftKey)) return;
		e.preventDefault();
		e.currentTarget.dispatchEvent(
			new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey, metaKey, shiftKey }),
		);
	}

	/** The half the reader is in, or none on a page of neither. */
	const here = $derived(items.find((leaf) => leaf.match(pathname)) ?? null);
	const top = $derived(here ?? items[0]);
	const others = $derived(items.filter((leaf) => leaf !== here).map((leaf) => leaf.title));
	/** What the button is called: where the reader is and what a press is for. */
	const named = $derived(here ? `${here.title} · switch to ${others.join(' or ')}` : label);
</script>

<div class="contents" bind:this={forms}>
	<PageNav
		{pathname}
		{items}
		{label}
		hints={false}
		class="grid grid-cols-2 group-data-[collapsible=icon]:hidden"
	/>
	<div class="hidden group-data-[collapsible=icon]:block">
		<DropdownMenu.Root bind:open>
			<!-- Focus given back when the menu closes is no question about the button, so only the keyboard's own opens its
			     name, and a pointer crossing it does not. It takes no pointer: it lies over the header's own button for the
			     sidebar, beside it. -->
			<Tooltip.Root ignoreNonKeyboardFocus disableHoverableContent delayDuration={REST_MS}>
				<Tooltip.Trigger>
					{#snippet child({ props })}
						<DropdownMenu.Trigger
							{...props}
							aria-label={named}
							class="group/switch ring-sidebar-ring relative block w-8 rounded-md pt-1.5 outline-hidden focus-visible:ring-2"
						>
							<span
								aria-hidden="true"
								class="bg-control-hover group-hover/switch:bg-muted-foreground/50 group-aria-expanded/switch:bg-muted-foreground/50 absolute inset-x-1 top-0 h-6 rounded-md transition-colors"
							></span>
							<span
								aria-hidden="true"
								class={[
									'bg-sidebar-accent ring-sidebar relative grid size-8 place-items-center rounded-md ring-2',
									here ? 'text-primary' : 'text-muted-foreground',
								]}
							>
								{#if top}<top.icon class="size-5 stroke-[1.5]" />{/if}
							</span>
						</DropdownMenu.Trigger>
					{/snippet}
				</Tooltip.Trigger>
				<Tooltip.Content side="right" align="center" hidden={open}>{named}</Tooltip.Content>
			</Tooltip.Root>
			<DropdownMenu.Content
				bind:ref={menu}
				side="right"
				align="start"
				sideOffset={8}
				class="min-w-64"
				aria-label={label}
			>
				{#each items as leaf (leaf.title)}
					<DropdownMenu.Item class="gap-3 py-2">
						{#snippet child({ props })}
							<a
								href={leaf.href}
								{...mergeProps({ onkeydown: keyed }, props)}
								aria-current={currentOf(leaf, pathname)}
							>
								<leaf.icon />
								<span class="grid">
									<span>{leaf.title}</span>
									{#if leaf.about}
										<span class="text-muted-foreground text-xs">{leaf.about}</span>
									{/if}
								</span>
								{#if leaf === here}
									<Check class="ms-auto" aria-hidden="true" />
								{/if}
							</a>
						{/snippet}
					</DropdownMenu.Item>
				{/each}
			</DropdownMenu.Content>
		</DropdownMenu.Root>
	</div>
</div>
