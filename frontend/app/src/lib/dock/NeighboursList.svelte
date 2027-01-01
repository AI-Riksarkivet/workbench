<script lang="ts">
	/**
	 * The items nearest one item, nearest first: each its small picture, its name, and how near it is, a bar beside the
	 * distance Lance answered (`nearness.ts` says what the bar means for each distance). Drawn by the inspector's
	 * Similar tab and by a maximized Atlas's pane, one place each in front at a time.
	 *
	 * Mounted, it asks: of the item the inspector is about, and again when that changes to one the list does not hold
	 * (`neighbours.svelte.ts`). While it lists any, the Atlas joins them to their item (`crossFilter.map.near`); gone, the
	 * Atlas is as it was. A neighbour chosen is the item the inspector is about, so Player and Row follow it, and the list
	 * stays where it is with a button that asks of the new one.
	 */
	import type { Hit } from '@workbench/explorer-api';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { Button } from '@ui-kit/core/button';
	import * as Empty from '@ui-kit/core/empty';
	import { PANEL_ICONS } from '#lib/dock/panel-icons.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import { documentRow } from '#lib/api/explore.api.ts';
	import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
	import NoSuchItem from '#lib/explore/components/NoSuchItem.svelte';
	import RowPreview from '#lib/explore/components/row-preview.svelte';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import { itemRow, missingItem } from '#lib/explore/item-row.ts';
	import { NEAREST, NEAREST_MOST, neighbours } from '#lib/explore/neighbours.svelte.ts';
	import { distanceText, nearness, scaleOf } from '#lib/explore/nearness.ts';
	import { shownItem } from '#lib/explore/shown-item.svelte.ts';
	import { hitKey, rowKeysOf } from '#lib/explore/utils.ts';
	import { statusOf } from '#lib/failure.ts';
	import { itemName, itemNameParts, WHOLE_DOCUMENT } from '#lib/item-name.ts';

	const view = activeView();
	const selected = shownItem(() => explore.active);

	const read = $derived(neighbours.read());
	const answer = $derived(read?.current ?? null);
	const listed = $derived<Hit[]>(answer?.rows.objects() ?? []);
	const scale = $derived(scaleOf(answer?.compared.metric ?? null));
	const near = (hit: Hit): number => Number(hit['_distance']);
	const range = $derived({
		nearest: listed.length > 0 ? near(listed[0]!) : 0,
		farthest: listed.length > 0 ? near(listed.at(-1)!) : 0,
	});
	const of = $derived(neighbours.of);
	/** What the item asked of is called: one a link opened carries its keys alone, so its
	 *  document's title names it, and no place is claimed for it. */
	const nameless = $derived(
		of !== null && view.titleFields.every((field) => of[field] == null || of[field] === ''),
	);
	const docRead = $derived(
		of && nameless && view.descriptor.declared.document
			? documentRow({ dataset: view.id, docId: view.docId(of) })
			: null,
	);
	/** `hit` as it is compared: a document opened as a whole is compared by its first page, so it is named by it. One
	 *  with a time keeps its own name: how long that part lasts is not known of the document alone. */
	const compared = (hit: Hit): Hit =>
		view.time(hit) === null ? { ...hit, [WHOLE_DOCUMENT]: false } : hit;
	const asked = $derived(of ? compared({ ...docRead?.current, ...of }) : null);
	const called = $derived(asked ? (nameless ? view.title(asked) : itemName(view, asked)) : '');
	const refused = $derived(of ? neighbours.refused(of) : null);
	/** The item asked of where no row is by its key: its document's, or none at all. */
	const itemRead = $derived(
		of && !answer && statusOf(read?.error) === 404 ? itemRow(view, of) : null,
	);
	/** The item the inspector is about, where the list is of another. */
	const other = $derived(
		of && selected.hit && hitKey(selected.hit) !== hitKey(of) ? selected.hit : null,
	);

	$effect(() => {
		if (answer) neighbours.holds(rowKeysOf(answer.rows));
	});
	$effect(() => neighbours.follow(selected.hit));
	$effect(() => {
		if (!of || !answer || answer.rows.length === 0) return;
		const lit = { of: hitKey(of), keys: rowKeysOf(answer.rows) };
		crossFilter.map.near = lit;
		return () => {
			// Mounted again elsewhere, the list lit them anew before this one went.
			if (crossFilter.map.near === lit) crossFilter.map.near = null;
		};
	});
</script>

{#snippet nothing(title: string, detail: string)}
	<Empty.Root size="sm" class="h-full">
		<Empty.Header>
			<Empty.Media variant="icon"><PANEL_ICONS.neighbours /></Empty.Media>
			<Empty.Title>{title}</Empty.Title>
			<Empty.Description>{detail}</Empty.Description>
		</Empty.Header>
	</Empty.Root>
{/snippet}

<!-- An item's name in a line: its title gives way, never its place, which alone tells two parts of one document apart. -->
{#snippet named(row: Record<string, unknown>, placed = true)}
	{@const { title, sep, place } = itemNameParts(view, row)}
	<span class="truncate">{title}</span>{#if placed}<span class="shrink-0 whitespace-pre">{sep}{place}</span>{/if}
{/snippet}

{#if of === null || asked === null}
	{@render nothing(
		'Nothing selected',
		'Select a result, or a point of the Atlas, to list the items nearest it.',
	)}
{:else}
	<div class="flex h-full min-h-0 flex-col" data-neighbours-of={hitKey(of)}>
		<div class="flex min-h-9 shrink-0 items-center gap-2 px-3 py-1 text-xs">
			<span class="text-muted-foreground shrink-0">Nearest to</span>
			{#if other}
				<Button
					variant="link"
					size="xs"
					class="min-w-0 shrink px-0"
					title="Open it again: {called}"
					onclick={() => explore.openItem(of)}>{@render named(asked, !nameless)}</Button
				>
				<Button
					variant="secondary"
					size="xs"
					class="ml-auto shrink-0"
					title="List the items nearest {itemName(view, compared(other))}"
					onclick={() => neighbours.ask(other)}
					><PANEL_ICONS.neighbours /> Nearest to the open item</Button
				>
			{:else}
				<span class="text-foreground flex min-w-0 font-medium" title={called}
					>{@render named(asked, !nameless)}</span
				>
			{/if}
		</div>
		<div class="cut-lines min-h-0 flex-1 overflow-auto">
			{#if refused !== null}
				{@render nothing('Not compared', refused)}
			{:else if read?.error && !answer}
				{@const missing = missingItem(view, of, itemRead)}
				{#if missing}
					<NoSuchItem {...missing} />
				{:else if statusOf(read.error) === 404}
					{@render nothing(
						'No item to compare',
						'This is a document as a whole. Open one of its parts, listed in Results, to list what is nearest it.',
					)}
				{:else}
					<ReadFailure
						what="The nearest items could not be listed."
						error={read.error}
						onretry={() => void read.refresh().catch(() => {})}
					/>
				{/if}
			{:else if !answer}
				<p class="text-muted-foreground p-3 text-sm" role="status">Finding the nearest items…</p>
			{:else if answer.compared.why !== null}
				{@render nothing('Nothing to compare', `${answer.compared.why}.`)}
			{:else}
				<ol aria-label="Nearest items, nearest first">
					{#each listed as hit (hitKey(hit))}
						{@const distance = near(hit)}
						{@const words = view.body(hit)}
						{@const active = selected.hit !== null && hitKey(selected.hit) === hitKey(hit)}
						<li>
							<button
								type="button"
								aria-pressed={active}
								onclick={() => explore.openItem(hit)}
								class={[
									'focus-visible:ring-ring flex w-full items-center gap-3 px-3 py-2 text-left transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2 focus-visible:ring-inset',
									active
										? 'bg-secondary shadow-[inset_2px_0_0_0_var(--primary)]'
										: 'hover:bg-accent',
								]}
							>
								{#if view.hasPreview}
									<span class="bg-muted flex h-10 w-14 flex-none overflow-hidden rounded-xs">
										<RowPreview row={hit} class="h-full w-full object-cover object-top" />
									</span>
								{/if}
								<span class="flex min-w-0 flex-1 flex-col gap-0.5" title={itemName(view, hit)}>
									<span class="flex min-w-0 text-sm leading-tight">{@render named(hit)}</span>
									{#if words}<span class="text-muted-foreground truncate text-xs">{words}</span
										>{/if}
								</span>
								<span class="flex shrink-0 items-center gap-2" title="{scale.name} {distance}">
									<span class="bg-muted h-1.5 w-16 overflow-hidden rounded-full" aria-hidden="true">
										<span
											class="bg-primary block h-full rounded-full"
											style:width="{nearness(answer.compared.metric, distance, range) * 100}%"
										></span>
									</span>
									<span class="text-muted-foreground w-12 text-right text-xs tabular-nums"
										><span class="sr-only">{`${scale.name} `}</span>{distanceText(distance)}</span
									>
								</span>
							</button>
						</li>
					{/each}
				</ol>
				{#if listed.length === NEAREST && neighbours.n === NEAREST}
					<div class="p-2 text-center">
						<Button variant="ghost" size="xs" onclick={() => (neighbours.n = NEAREST_MOST)}
							>List the nearest {NEAREST_MOST}</Button
						>
					</div>
				{/if}
			{/if}
		</div>
	</div>
{/if}
