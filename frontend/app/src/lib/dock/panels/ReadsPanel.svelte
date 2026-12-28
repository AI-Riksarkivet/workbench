<script module lang="ts">
	import { SvelteSet } from 'svelte/reactivity';
	import type { ShownIn } from '#lib/read-list/doors.ts';

	/** What the reader chose, kept across the dock remounting the panel (moved, maximized, popped out). */
	const kept = $state<{ place: ShownIn | null }>({ place: null });
	const unfolded = new SvelteSet<number>();
</script>

<script lang="ts">
	/**
	 * What this tab asked of the open dataset's tables, newest first, and what each read cost (the glossary's Load
	 * times): the door in words, what was asked, its tables and versions, rows, bytes and time, and the bound that cut
	 * it, as the service said of each answer (`#lib/api/read-log.svelte.ts`). The reads of one gesture are one line; a
	 * line unfolds to the whole. The list is this tab's alone: a reload starts it again.
	 */
	import { ChevronDown, ClipboardCopy, FileStack, ListFilter, ListX } from '@lucide/svelte';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import * as Empty from '@ui-kit/core/empty';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import * as Table from '@ui-kit/core/table';
	import { KEPT_READS, readLog } from '#lib/api/read-log.svelte.ts';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { counted } from '#lib/words.ts';
	import type { FooterFields } from '#lib/dock/panel-footer.ts';
	import ReadRow from '#lib/read-list/ReadRow.svelte';
	import { SHOWN_IN } from '#lib/read-list/doors.ts';
	import { byPlace, listReads, readsAsText } from '#lib/read-list/list.ts';
	import { DATE_LOCALE } from '#lib/dates.ts';

	let { dataset }: { dataset: string } = $props();

	const COLUMNS = 5;
	const EVERYWHERE = 'all';

	const items = $derived(
		listReads(readLog.reads.filter((read) => read.dataset === null || read.dataset === dataset)),
	);
	const places = $derived(byPlace(items, SHOWN_IN));
	/** The panel narrowed to, while it still has a read. */
	const place = $derived(places.some(([name]) => name === kept.place) ? kept.place : null);
	const listed = $derived(
		place === null ? items : items.filter((item) => item.door.shownIn === place),
	);
	const running = $derived(items.filter((item) => item.state === 'running').length);
	const slowest = $derived(Math.max(0, ...listed.map((item) => item.ms ?? 0)));

	// A running read's time moves: the clock ticks while one runs, and stands still otherwise.
	let now = $state(performance.now());
	$effect(() => {
		if (running === 0) return;
		const timer = setInterval(() => (now = performance.now()), 100);
		return () => clearInterval(timer);
	});

	const clock = (at: number): string =>
		new Date(at).toLocaleTimeString(DATE_LOCALE, { timeStyle: 'medium' });

	/** What the copy did, on its button until the next. */
	let copied = $state<'copied' | 'refused' | null>(null);
	async function copy(event: MouseEvent & { currentTarget: HTMLElement }): Promise<void> {
		const view = event.currentTarget.ownerDocument.defaultView ?? window;
		try {
			await view.navigator.clipboard.writeText(readsAsText(listed, clock));
			copied = 'copied';
		} catch {
			copied = 'refused';
		}
		setTimeout(() => (copied = null), 2000);
	}
	const copyWords = $derived(
		copied === 'copied' ? 'Copied' : copied === 'refused' ? 'Not copied' : 'Copy as text',
	);

	function clear(): void {
		readLog.clear();
		unfolded.clear();
	}

	const footer = $derived.by((): FooterFields => ({
		shown: [
			counted(listed.length, 'load'),
			...(running > 0 ? [`${running.toLocaleString()} running`] : []),
		].join(' · '),
		cut:
			readLog.dropped > 0
				? {
						text: `${readLog.dropped.toLocaleString()} older let go`,
						detail: `This tab keeps its last ${KEPT_READS} requests; ${readLog.dropped.toLocaleString()} older ones were let go.`,
					}
				: null,
		settling: running > 0,
	}));
</script>

{#snippet filters()}
	{#if places.length > 0}
		<DropdownMenu.Root>
			<DropdownMenu.Trigger class={buttonVariants({ variant: 'ghost', size: 'xs' })}>
				<ListFilter />
				{place === null ? 'Every panel' : place === 'Page' ? 'The page itself' : place}
				<ChevronDown />
			</DropdownMenu.Trigger>
			<DropdownMenu.Content align="start" class="w-52">
				<DropdownMenu.Label class="text-muted-foreground text-xs">Loaded for</DropdownMenu.Label>
				<DropdownMenu.RadioGroup
					value={place ?? EVERYWHERE}
					onValueChange={(value: string) =>
						(kept.place = SHOWN_IN.find((name) => name === value) ?? null)}
				>
					<DropdownMenu.RadioItem value={EVERYWHERE}>
						<span class="flex-1">Every panel</span>
						<span class="text-muted-foreground tabular-nums">{items.length}</span>
					</DropdownMenu.RadioItem>
					{#each places as [name, n] (name)}
						<DropdownMenu.RadioItem value={name}>
							<span class="flex-1">{name === 'Page' ? 'The page itself' : name}</span>
							<span class="text-muted-foreground tabular-nums">{n}</span>
						</DropdownMenu.RadioItem>
					{/each}
				</DropdownMenu.RadioGroup>
			</DropdownMenu.Content>
		</DropdownMenu.Root>
	{/if}
{/snippet}

{#snippet modes()}
	<FitItem id="reads-copy" steps="icon:1">
		<FitTip tip="Copy as text">
			{#snippet control(props)}
				<Button {...props} variant="ghost" size="xs" aria-label={copyWords} onclick={copy}>
					<ClipboardCopy /><span data-fit-word>{copyWords}</span>
				</Button>
			{/snippet}
		</FitTip>
	</FitItem>
	<FitItem id="reads-clear" steps="icon:1">
		<FitTip tip="Clear">
			{#snippet control(props)}
				<Button {...props} variant="ghost" size="xs" aria-label="Clear" onclick={clear}>
					<ListX /><span data-fit-word>Clear</span>
				</Button>
			{/snippet}
		</FitTip>
	</FitItem>
{/snippet}

{#snippet more()}
	<PanelHelp
		title="How to read the list"
		items={[
			'Each line is one question this page asked of the dataset. Open it to see the whole of what was read.',
			'The bar is its time against the slowest listed. The full colour is the service’s own work; the rest is the way there and back.',
			'Fetched is what was read from storage. A kept answer or your browser’s own copy fetched nothing.',
			'A yellow mark names the bound that stopped a read before it had everything.',
			'The list is this tab’s alone and starts again when the page is reloaded. Pictures and sound, which the browser fetches by itself, are not on it.',
		]}
	/>
{/snippet}

<PanelFrame
	name="Load times"
	filters={places.length > 0 ? filters : undefined}
	modes={items.length > 0 ? modes : undefined}
	{more}
	footer={items.length > 0 ? footer : undefined}
>
	{#if listed.length === 0}
		<div class="grid h-full place-items-center">
			<Empty.Root size="sm">
				<Empty.Header>
					<Empty.Media variant="icon"><FileStack /></Empty.Media>
					<Empty.Title>Nothing loaded yet</Empty.Title>
					<Empty.Description
						>What this page asks of the dataset is listed here as it is asked.</Empty.Description
					>
				</Empty.Header>
			</Empty.Root>
		</div>
	{:else}
		<!-- The element itself and not `Table.Root`, whose own scroll container its heading could not stick through. -->
		<table class="w-full text-xs" aria-label="What this page loaded">
			<Table.Header class="bg-card sticky top-0 z-10">
				<Table.Row class="hover:bg-transparent">
					<Table.Head class="h-8 pl-9 text-xs">Asked for</Table.Head>
					<Table.Head class="hidden h-8 text-xs @2xl:table-cell">Table</Table.Head>
					<Table.Head class="hidden h-8 text-right text-xs @lg:table-cell">Rows</Table.Head>
					<Table.Head class="hidden h-8 text-right text-xs @xl:table-cell">Fetched</Table.Head>
					<Table.Head class="h-8 text-xs">Time</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{#each listed as item (item.id)}
					<ReadRow
						{item}
						{slowest}
						{now}
						columns={COLUMNS}
						open={unfolded.has(item.id)}
						onopen={() => {
							if (!unfolded.delete(item.id)) unfolded.add(item.id);
						}}
					/>
				{/each}
			</Table.Body>
		</table>
	{/if}
</PanelFrame>
