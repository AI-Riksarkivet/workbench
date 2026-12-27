<script lang="ts">
	// Saved searches (beside the search bar): save the current search under a name, and apply or
	// delete a saved one. A thin view over the savedViews store; the query logic lives in
	// `#lib/explore/saved-views.ts`. Saved searches are kept per dataset.
	//
	// The design system's popover, like the search bar's other menus (Settings, Help), so
	// the four triggers share one open/close behaviour and one surface treatment.
	import { Bookmark, Check, X } from '@lucide/svelte';
	import * as Popover from '@ui-kit/core/popover';
	import { activeView, type SearchSpec } from '@workbench/explorer-api';
	import { filterLabel } from '#lib/explore/filters/filters.ts';
	import { readSpec } from '#lib/explore/saved-views.ts';
	import { savedViews } from '#lib/explore/saved-views.svelte.ts';
	import { Badge, Button, buttonVariants } from '@ui-kit/core';
	import { Input } from '@ui-kit/core/input';

	let { spec, onapply }: { spec: SearchSpec; onapply: (s: SearchSpec) => void } = $props();

	let open = $state(false);
	let name = $state('');
	const dataset = $derived(activeView().datasetParam() ?? '');
	const views = $derived(savedViews.forDataset(dataset));

	// The store loads once per session; mounting it here rather than in the layout keeps the fetch with
	// the only surface that reads it. `load()` is idempotent, so a second popover mount just re-reads.
	$effect(() => {
		if (!savedViews.ready && savedViews.unreadable === null) void savedViews.load();
	});

	/** What a saved search asks for, in one line. */
	const searchedAs = ({ q, filters = [] }: SearchSpec): string =>
		[...(q ? [`“${q}”`] : []), ...filters.map((f) => filterLabel(f))].join(', ') || 'Everything';

	async function save(): Promise<void> {
		if (!name.trim()) return;
		await savedViews.save(name, spec, dataset);
		name = '';
	}
	function apply(s: SearchSpec): void {
		onapply({ ...s });
		open = false;
	}
</script>

<Popover.Root bind:open>
	<Popover.Trigger class={buttonVariants({ variant: 'ghost', size: 'xs' })} title="Saved searches">
		<Bookmark />
		<span>Saved searches</span>
		{#if views.length}
			<Badge variant="secondary" class="px-1.5 py-0 text-xs">{views.length}</Badge>
		{/if}
	</Popover.Trigger>

	<Popover.Content class="w-64 p-2 text-xs">
		<div class="flex gap-1">
			<Input
				bind:value={name}
				placeholder="Save this search as…"
				aria-label="Name of the search to save"
				size="sm"
				onkeydown={(e) => e.key === 'Enter' && save()}
			/>
			<Button
				size="icon-sm"
				disabled={!name.trim() || !savedViews.ready}
				onclick={save}
				aria-label="Save search"
				title={savedViews.ready
					? 'Save search'
					: 'Saving is disabled until your saved searches load'}
			>
				<Check />
			</Button>
		</div>

		{#if savedViews.unreadable}
			<!-- The point of the whole change: an empty list and an unreadable one look identical, and
				     only one of them means the reader's saved searches are still there. Saving stays disabled above, so
				     nothing can be written over a record we could not read. -->
			<p class="text-destructive mt-2 text-xs">
				{savedViews.unreadable}
			</p>
		{:else if views.length}
			<ul class="mt-2 flex flex-col gap-0.5">
				{#each views as v (v.name)}
					{@const read = readSpec(v.spec)}
					<li class="hover:bg-muted/60 flex items-center gap-1 rounded-md">
						<button
							class="flex-1 truncate px-2 py-1 text-left text-xs"
							title={searchedAs(read.spec)}
							onclick={() => apply(read.spec)}
						>
							{v.name}
							{#if read.left}<span class="text-muted-foreground">· without its old filters</span
								>{/if}
						</button>
						<Button
							variant="ghost"
							size="icon-xs"
							class="hover:text-destructive"
							title="Delete saved search"
							aria-label="Delete saved search {v.name}"
							onclick={() => void savedViews.remove(v.name, dataset)}
						>
							<X />
						</Button>
					</li>
				{/each}
			</ul>
		{:else}
			<p class="text-muted-foreground mt-2 px-1 text-xs">No saved searches yet.</p>
		{/if}
	</Popover.Content>
</Popover.Root>
