<script lang="ts">
	// The page's store in the performance readout (`perf.ts`, `perf=1`): a chip in the page's corner with the bytes the
	// page's Arrow store holds, its entries and its evictions, on every page, a canvas or none. A click (or Alt and a
	// click, as on a canvas's chip) copies the page's readings, which carry the store's whole reading. Read four times a
	// second while it is shown.
	import { store, type StoreStats } from '@workbench/arrow/store';
	import { pageReadings } from '@workbench/gpu/perf';

	let reading = $state.raw<StoreStats>(store.stats());
	let copied = $state<'copied' | 'refused' | null>(null);

	$effect(() => {
		const timer = setInterval(() => (reading = store.stats()), 250);
		return () => clearInterval(timer);
	});

	const mib = (bytes: number): string => (bytes / 2 ** 20).toFixed(1);

	async function copy(): Promise<void> {
		reading = store.stats();
		try {
			await navigator.clipboard.writeText(JSON.stringify(pageReadings(), null, 2));
			copied = 'copied';
		} catch {
			copied = 'refused';
		}
		setTimeout(() => (copied = null), 1500);
	}
</script>

<button
	type="button"
	class="border-border bg-card/90 text-foreground focus-visible:ring-ring fixed bottom-2 left-2 z-50 rounded-md border px-1.5 py-0.5 font-mono text-[10px] leading-4 tabular-nums shadow-sm backdrop-blur outline-none focus-visible:ring-2"
	title="The page’s Arrow store: the bytes its answers hold against its budget, its entries (held by a view / in all) and the entries evicted past the budget. A click copies the page’s readings."
	onclick={() => void copy()}
	data-testid="store-readout"
	data-bytes={reading.bytes}
	data-entries={reading.entries}
	data-evictions={reading.evictions}
>
	{#if copied === 'copied'}
		perf · readings copied
	{:else if copied === 'refused'}
		perf · the readings could not be copied
	{:else}
		store · {mib(reading.bytes)} / {mib(reading.budget)} MiB · {reading.held}/{reading.entries} entries
		·
		{reading.evictions} evicted
	{/if}
</button>
