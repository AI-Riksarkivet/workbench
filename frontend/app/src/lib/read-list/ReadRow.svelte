<script lang="ts">
	/**
	 * One read of the Load times panel's list: what was asked, its tables and versions, its rows and bytes, and its time
	 * as a bar against the slowest listed, the service's own share of it in full colour. It unfolds to the whole of what
	 * is known.
	 */
	import { ChevronRight, FileStack } from '@lucide/svelte';
	import { Spinner } from '@ui-kit/core/spinner';
	import { StatusMark } from '@ui-kit/core/status-mark';
	import * as Table from '@ui-kit/core/table';
	import { readTime } from '#lib/dock/panel-footer.ts';
	import { PANEL_ICONS } from '#lib/dock/panel-icons.ts';
	import ReadDetail from './ReadDetail.svelte';
	import { fromText, partsText, tableName, type Listed } from './list.ts';
	import type { ShownIn } from './doors.ts';

	let {
		item,
		slowest,
		now,
		open,
		onopen,
		columns,
	}: {
		item: Listed;
		/** The longest time in the list, in milliseconds: the bar's whole width. */
		slowest: number;
		/** The page's clock while a read runs. */
		now: number;
		open: boolean;
		onopen: () => void;
		/** How many columns the table has, which the unfolded row spans. */
		columns: number;
	} = $props();

	const id = $props.id();
	const ICONS: Readonly<Record<ShownIn, typeof FileStack>> = {
		Results: PANEL_ICONS.results,
		Rows: PANEL_ICONS.results,
		Player: PANEL_ICONS.player,
		Row: PANEL_ICONS.row,
		Similar: PANEL_ICONS.neighbours,
		Atlas: PANEL_ICONS.atlas,
		Graph: PANEL_ICONS.graph,
		Tree: PANEL_ICONS.tree,
		Query: PANEL_ICONS.query,
		Schema: PANEL_ICONS.schema,
		Page: FileStack,
	};
	const Icon = $derived(ICONS[item.door.shownIn]);
	const ms = $derived(item.ms ?? Math.max(0, now - item.reads[0]!.started));
	const share = (of: number): string => `${Math.min(100, (of / Math.max(slowest, 1)) * 100)}%`;
	const parts = $derived(partsText(item));
	/** Why it has no answer: a failure, or that nobody waited for one. */
	const unanswered = $derived(
		item.state === 'failed'
			? (item.why ?? 'It failed.')
			: item.state === 'stopped'
				? (item.why ?? 'Given up: what it was for is no longer shown.')
				: null,
	);
	const first = $derived(item.tables[0]);
	const others = $derived(item.tables.length - 1 + item.moreTables);
</script>

<Table.Row
	class={['group cursor-pointer', open && 'bg-muted/40 border-b-transparent']}
	data-read-state={item.state}
	onclick={onopen}
>
	<th scope="row" class="w-full max-w-0 px-2 py-1.5 text-left font-normal">
		<div class="flex min-w-0 items-start gap-2">
			<button
				type="button"
				class="text-muted-foreground group-hover:text-foreground focus-visible:ring-ring mt-0.5 shrink-0 outline-none focus-visible:ring-2"
				aria-expanded={open}
				aria-controls={open ? `${id}-detail` : undefined}
				aria-label="What {item.door.name} read"
				onclick={(event) => {
					event.stopPropagation();
					onopen();
				}}
			>
				<ChevronRight
					class={['size-3.5 transition-transform duration-(--duration-fast)', open && 'rotate-90']}
				/>
			</button>
			<Icon class="text-muted-foreground mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
			<div class="min-w-0 flex-1">
				<div class="flex min-w-0 items-center gap-2">
					<span class="text-foreground truncate">{item.door.name}</span>
					{#if parts}<span class="text-muted-foreground shrink-0">{parts}</span>{/if}
					{#if item.resent > 0}<span class="text-muted-foreground shrink-0">asked again</span>{/if}
					{#if item.cut.length > 0}
						<span
							class="flex min-w-24 shrink-[100] items-center gap-1.5"
							title={item.cut.map((c) => `${c.bound}: ${c.value}`).join('; ')}
						>
							<StatusMark tone="warning" size="sm" />
							<span class="truncate">Cut: {item.cut[0]!.bound}, {item.cut[0]!.value}</span>
						</span>
					{/if}
				</div>
				{#if item.state === 'running'}
					<p class="text-muted-foreground">Waiting for the answer</p>
				{:else if unanswered}
					<p
						class={[
							'truncate',
							item.state === 'failed' ? 'text-destructive-ink' : 'text-muted-foreground',
						]}
						title={unanswered}
					>
						{unanswered}
					</p>
				{:else if item.asked ?? item.door.about}
					{@const asked = item.asked ?? item.door.about}
					<p class="text-muted-foreground truncate" title={asked}>{asked}</p>
				{/if}
			</div>
		</div>
	</th>
	<Table.Cell class="hidden max-w-56 py-1.5 align-top @2xl:table-cell">
		{#if first}
			<span class="flex items-baseline gap-1.5" title={item.tables.map((t) => t.table).join('\n')}>
				<span class="text-foreground truncate">{tableName(first.table)}</span>
				<span class="text-muted-foreground shrink-0 font-mono text-[11px]">v{first.version}</span>
				{#if others > 0}<span class="text-muted-foreground shrink-0">+{others}</span>{/if}
			</span>
		{/if}
	</Table.Cell>
	<Table.Cell class="hidden py-1.5 text-right align-top tabular-nums @lg:table-cell"
		>{item.rows === null ? '' : item.rows.toLocaleString()}</Table.Cell
	>
	<Table.Cell
		class={[
			'hidden py-1.5 text-right align-top whitespace-nowrap tabular-nums @xl:table-cell',
			(item.from !== 'read' || item.bytes === null) && 'text-muted-foreground',
		]}>{item.said ? fromText(item) : ''}</Table.Cell
	>
	<Table.Cell class="py-1.5 align-top">
		<div class="flex w-28 items-center gap-2 @xl:w-44">
			<span class="bg-muted relative h-1.5 min-w-8 flex-1 overflow-hidden" aria-hidden="true">
				<span
					class={[
						'absolute inset-y-0 left-0',
						item.state === 'failed' ? 'bg-destructive/45' : 'bg-primary/40',
					]}
					style:width={share(ms)}
				></span>
				{#if item.serviceMs !== null}
					<span
						class="bg-primary absolute inset-y-0 left-0"
						style:width={share(Math.min(item.serviceMs, ms))}
					></span>
				{/if}
			</span>
			<span class="flex w-16 shrink-0 items-center justify-end gap-1 tabular-nums">
				{#if item.state === 'running'}<Spinner class="size-3" aria-hidden="true" />{/if}
				{readTime(ms)}
			</span>
		</div>
	</Table.Cell>
</Table.Row>
{#if open}
	<Table.Row class="bg-muted/40 hover:bg-muted/40" id="{id}-detail">
		<Table.Cell colspan={columns} class="p-0 whitespace-normal">
			<ReadDetail {item} />
		</Table.Cell>
	</Table.Row>
{/if}
