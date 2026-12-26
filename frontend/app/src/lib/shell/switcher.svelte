<script lang="ts">
	import { Check } from '@lucide/svelte';
	import { goto } from '$app/navigation';
	import * as Combobox from '@ui-kit/core/combobox';
	import { useSidebar } from '@ui-kit/core/sidebar';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import type { PageNavSwitcher } from './nav-config.ts';

	// The sidebar's switcher of the object a half of the product is about: the design system's combobox, naming the
	// open one, its list the ones opened lately, and under the list the way to them all. Collapsed to icons, its
	// trigger is the object's icon alone, named by the rail's own tooltip, still the same combobox and the same list.
	let { switcher }: { switcher: PageNavSwitcher } = $props();

	const sidebar = useSidebar();
	const iconOnly = $derived(sidebar.state === 'collapsed' && !sidebar.isMobile);
	let open = $state(false);
	let term = $state('');

	/** The recents the search keeps, in their order: it is the caller's (`shouldFilter={false}`), so the way to the
	 *  whole list is never a row of it, never counted and never the row Enter picks. */
	const matched = $derived.by(() => {
		const words = term.trim().toLowerCase();
		if (words === '') return switcher.recents;
		return switcher.recents.filter((place) =>
			`${place.name} ${place.detail ?? ''} ${place.title}`.toLowerCase().includes(words),
		);
	});

	/** What the closed switcher names: the open object, and what it is besides (a dataset's source). */
	const named = $derived(
		switcher.chosen === null
			? switcher.placeholder
			: [switcher.chosen.name, switcher.chosen.detail].filter(Boolean).join(' · '),
	);

	/** Go to a place chosen from the list: a navigation like any link, so a place that no longer opens says so on
	 *  its own page. */
	function go(href: string): void {
		close();
		void goto(href);
	}

	/** Close the list, its search cleared for the next time it opens. */
	function close(): void {
		open = false;
		term = '';
	}
</script>

{#snippet trigger(props: Record<string, unknown>)}
	<!-- One trigger, open or as an icon: the rail's own `collapsible=icon` state hides its words, so collapsing the rail
	     changes no markup under the open list's anchor. -->
	<Combobox.Trigger
		{...props}
		aria-label={switcher.label}
		title={iconOnly ? undefined : (switcher.chosen?.title ?? undefined)}
		class="ps-[5px] group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0 group-data-[collapsible=icon]:[&>svg]:hidden"
	>
		<span class="flex min-w-0 items-center gap-2">
			<switcher.icon
				class="text-muted-foreground size-5! shrink-0 stroke-[1.5]"
				aria-hidden="true"
			/>
			<span class="truncate group-data-[collapsible=icon]:hidden"
				>{switcher.chosen?.name ?? switcher.placeholder}</span
			>
			{#if switcher.chosen?.detail}
				<!-- What the dataset is besides gives way before its name does. -->
				<span
					class="text-muted-foreground min-w-0 shrink-[4] truncate text-xs group-data-[collapsible=icon]:hidden"
					>{switcher.chosen.detail}</span
				>
			{/if}
		</span>
	</Combobox.Trigger>
{/snippet}

<Combobox.Root bind:open onOpenChange={(next) => next || (term = '')}>
	<!-- Collapsed, it is named as every icon of the rail is: its tooltip, on a hover and on the keyboard's focus. The
	     tooltip is there either way and hidden while the rail is open, as the menu buttons' is, so collapsing the rail
	     never remounts the trigger the open list is anchored to. -->
	<Tooltip.Root>
		<Tooltip.Trigger>
			{#snippet child({ props })}
				{@render trigger(props)}
			{/snippet}
		</Tooltip.Trigger>
		<Tooltip.Content side="right" align="center" hidden={!iconOnly}
			>{switcher.label}: {named}</Tooltip.Content
		>
	</Tooltip.Root>
	<Combobox.Content
		side={iconOnly ? 'right' : 'bottom'}
		label={switcher.search}
		noun={switcher.noun}
		shouldFilter={false}
	>
		<Combobox.Input bind:value={term} placeholder={switcher.search} />
		{#if term.trim() === ''}
			<Combobox.Empty>{switcher.empty}</Combobox.Empty>
		{:else}
			<Combobox.Empty />
		{/if}
		<Combobox.List aria-label={switcher.noun.other}>
			{#if matched.length > 0}
				<Combobox.Group heading="Recent">
					{#each matched as place (place.key)}
						<Combobox.Item value={place.key} title={place.title} onSelect={() => go(place.href)}>
							<span class="truncate">{place.name}</span>
							{#if place.detail}
								<span class="text-muted-foreground ms-auto shrink-0 text-xs">{place.detail}</span>
							{/if}
							{#if switcher.chosen?.title === place.title}
								<Check class={place.detail ? '' : 'ms-auto'} aria-label="open now" />
							{/if}
						</Combobox.Item>
					{/each}
				</Combobox.Group>
			{/if}
		</Combobox.List>
		<a
			href={switcher.all.href}
			onclick={close}
			class="text-foreground hover:bg-accent focus-visible:ring-ring border-border block border-t px-3 py-2 text-sm outline-none focus-visible:ring-2"
			>{switcher.all.title}</a
		>
	</Combobox.Content>
</Combobox.Root>
