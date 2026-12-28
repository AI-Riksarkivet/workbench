<script lang="ts">
	/**
	 * THE SHEET OF SHORTCUTS: every key the page in front answers to, by what it does, opened by `?` from anywhere but a
	 * field, a menu or a dialog, in a popped-out panel's window too, where it then opens, from the account menu and from the command palette.
	 * What it lists is what the page's own handlers are made of (`shortcuts.svelte.ts`), narrowed as the reader types.
	 */
	import { BitsConfig } from 'bits-ui';
	import * as Sheet from '@ui-kit/core/sheet';
	import { SearchInput } from '@ui-kit/core/search-input';
	import Keycaps from '@workbench/keys/Keycaps.svelte';
	import { keyIsTaken } from '@workbench/keys/owner';
	import { pressed, printed, type Shortcut } from '@workbench/keys';
	import { hearKeysInPopouts } from './popouts.svelte.ts';
	import { EVERYWHERE, shortcuts } from './shortcuts.svelte.ts';

	let term = $state('');

	const said = (item: Shortcut): string =>
		`${item.does} ${printed(item).flat().join(' ')}`.toLowerCase();
	const groups = $derived(
		shortcuts.open
			? shortcuts.groups
					.map((group) => ({
						...group,
						items: group.items.filter((item) =>
							term
								.toLowerCase()
								.split(/\s+/)
								.every((word) => said(item).includes(word)),
						),
					}))
					.filter((group) => group.items.length > 0)
			: [],
	);

	/** A closed select's trigger, which has the focus right after a choice was made and does nothing with `?`. */
	const onClosedSelect = (e: KeyboardEvent): boolean =>
		e.target instanceof Element &&
		e.target.matches('button[role="combobox"][aria-expanded="false"]');

	function onkeydown(e: KeyboardEvent): void {
		if (e.defaultPrevented || !pressed(e, EVERYWHERE.sheet)) return;
		if (keyIsTaken(e) && !onClosedSelect(e)) return;
		e.preventDefault();
		shortcuts.show(e.view?.document);
	}
	hearKeysInPopouts(onkeydown);
	shortcuts.closeWithItsWindow();
</script>

<svelte:window {onkeydown} />

<BitsConfig defaultPortalTo={shortcuts.in.body}>
	<Sheet.Root
		bind:open={shortcuts.open}
		onOpenChange={(open) => {
			if (!open) term = '';
		}}
	>
		<Sheet.Content class="gap-0 data-[side=right]:sm:max-w-md">
			<Sheet.Header class="gap-1 pb-3">
				<Sheet.Title class="text-lg">Keyboard shortcuts</Sheet.Title>
				<Sheet.Description class="text-xs">What the keys do on this page.</Sheet.Description>
			</Sheet.Header>
			<div class="px-4 pb-3">
				<SearchInput label="Find a shortcut" bind:value={term} class="w-full" />
			</div>
			<div
				class="border-border flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto border-t px-4 py-4"
			>
				{#each groups as group (group.heading)}
					<section aria-label={group.heading}>
						<h3 class="text-muted-foreground mb-1 text-xs">{group.heading}</h3>
						{#if group.note}
							<p class="text-muted-foreground mb-1.5 text-xs">{group.note}</p>
						{/if}
						<dl>
							{#each group.items as item (item.does)}
								<div
									class="border-border/60 flex items-center justify-between gap-6 border-b py-1.5 last:border-b-0"
								>
									<dt class="min-w-0 text-sm">{item.does}</dt>
									<dd class="shrink-0"><Keycaps shortcut={item} /></dd>
								</div>
							{/each}
						</dl>
					</section>
				{:else}
					<p class="text-muted-foreground py-8 text-center text-sm">No shortcut does that.</p>
				{/each}
			</div>
		</Sheet.Content>
	</Sheet.Root>
</BitsConfig>
