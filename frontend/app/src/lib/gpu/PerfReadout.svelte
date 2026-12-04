<script lang="ts">
	// A canvas's performance readout (`perf.ts`, #51): a small chip in a corner of the canvas with the rate and the
	// median frame time, which opens the whole reading and "Copy readings". It exists only while `perf=1` is on: a
	// canvas renders it only when it holds a meter. The meter is read four times a second while it is shown. A press on
	// it stays its own: the canvas under it (a time strip seeks on a press) never sees it.
	import * as Popover from '@riksarkivet/ui/popover';
	import { pageReadings, type CanvasReading, type FrameMeter } from './perf.ts';
	import type { Distribution } from './perf-stats.ts';

	let { meter, class: className }: { meter: FrameMeter; class?: string } = $props();

	let reading = $state.raw<CanvasReading | null>(null);
	let told = $state<string | null>(null);
	/** The readings as text, shown to copy by hand where the clipboard refused them. */
	let byHand = $state<string | null>(null);

	$effect(() => {
		const source = meter;
		const read = () => (reading = source.reading());
		read();
		const timer = setInterval(read, 250);
		return () => clearInterval(timer);
	});

	const ABOUT =
		'Performance readout. This canvas draws on demand, not continuously: frames a second is the rate while frames are being drawn, and an idle canvas shows none (not zero, not sixty). Frame time runs from the start of the work that produces a frame to the GPU reporting it done: "prepare" is the CPU’s part before the GPU is handed the frame, "render" the rest. When frames come faster than the GPU finishes them, each waits behind the ones before it, and its time includes that wait: the backlog says how many were in flight at the worst moment.';

	const ms = (value: number): string => value.toFixed(value < 10 ? 2 : 1);
	const spread = (d: Distribution): string =>
		`${ms(d.median)} / ${ms(d.p95)} / ${ms(d.p99)} / ${ms(d.max)}`;

	const chip = $derived.by(() => {
		if (reading === null || reading.frames === 0) return 'perf · no frames yet';
		const rate = reading.rate === null ? 'idle' : `${Math.round(reading.rate)}/s`;
		const median = reading.frameMs ? `${ms(reading.frameMs.median)} ms` : '…';
		return `perf · ${rate} · ${median}`;
	});

	async function copy(): Promise<void> {
		const text = JSON.stringify(pageReadings(), null, 2);
		try {
			await navigator.clipboard.writeText(text);
			told = 'Copied the readings of every canvas on the page.';
			byHand = null;
		} catch {
			told = 'The readings could not be copied here: select them below and copy them by hand.';
			byHand = text;
		}
	}
</script>

<Popover.Root>
	<Popover.Trigger
		class={[
			'border-border bg-card/90 text-foreground focus-visible:ring-ring rounded-md border px-1.5 py-0.5 font-mono text-[10px] leading-4 tabular-nums shadow-sm backdrop-blur outline-none focus-visible:ring-2',
			className,
		]}
		title={ABOUT}
		onpointerdown={(e: PointerEvent) => e.stopPropagation()}
		data-testid="perf-readout"
		data-canvas={meter.name}
		data-frames={reading?.frames ?? 0}
		data-rebuilds={reading?.rebuilds ?? undefined}
	>
		{chip}
	</Popover.Trigger>
	<Popover.Content class="flex w-80 flex-col gap-2 p-3 text-xs" data-testid="perf-panel">
		<h3 class="text-sm font-medium">Performance: {meter.name}</h3>
		<p class="text-muted-foreground">{ABOUT}</p>
		{#if reading}
			<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 tabular-nums">
				<dt class="text-muted-foreground">Frames a second</dt>
				<dd>
					{reading.rate === null ? 'idle (no frames now)' : Math.round(reading.rate)}
					<span class="text-muted-foreground">({reading.frames} frames in all)</span>
				</dd>
				{#if reading.rebuilds !== null}
					<dt class="text-muted-foreground">Rebuilt</dt>
					<dd>
						{reading.rebuilds}
						<span class="text-muted-foreground">frames built their geometry again</span>
					</dd>
				{/if}
				<dt class="text-muted-foreground">Frame time, ms</dt>
				<dd>
					{#if reading.frameMs}
						{spread(reading.frameMs)}
						<span class="text-muted-foreground"
							>median / p95 / p99 / max, last {reading.frameMs.count}</span
						>
					{:else}
						no frames yet
					{/if}
				</dd>
				<dt class="text-muted-foreground" title={reading.prepareTime}>Prepare, ms</dt>
				<dd title={reading.prepareTime}>{reading.prepareMs ? spread(reading.prepareMs) : '–'}</dd>
				<dt class="text-muted-foreground" title={reading.renderTime}>Render, ms</dt>
				<dd title={reading.renderTime}>{reading.renderMs ? spread(reading.renderMs) : '–'}</dd>
				<dt class="text-muted-foreground">Backlog</dt>
				<dd>
					{reading.backlogMax === null
						? '–'
						: `${reading.backlogMax} frame${reading.backlogMax === 1 ? '' : 's'} in flight at most`}
				</dd>
				<dt class="text-muted-foreground">Over 16.7 / 33.3 ms</dt>
				<dd>{reading.frameMs ? `${reading.frameMs.over16} / ${reading.frameMs.over33}` : '–'}</dd>
				<dt class="text-muted-foreground">GPU time, ms</dt>
				<dd>
					{#if reading.gpuMs}
						{spread(reading.gpuMs)}
						<span class="text-muted-foreground">last {reading.gpuMs.count}</span>
					{:else}
						{reading.gpuTime.startsWith('not available') ? reading.gpuTime : 'no samples yet'}
					{/if}
				</dd>
				<dt class="text-muted-foreground">Drawn</dt>
				<dd>
					{#each Object.entries(reading.drawn) as [name, value] (name)}
						<span class="mr-2 inline-block">{name}: {value.toLocaleString('en')}</span>
					{:else}
						nothing yet
					{/each}
				</dd>
				<dt class="text-muted-foreground">Draw calls</dt>
				<dd>{reading.drawCalls ?? reading.drawCallsNote ?? '–'}</dd>
				{#if reading.canvas}
					<dt class="text-muted-foreground">Canvas</dt>
					<dd>
						{reading.canvas.width}×{reading.canvas.height} px
						<span class="text-muted-foreground"
							>({reading.canvas.cssWidth}×{reading.canvas.cssHeight} css)</span
						>
					</dd>
				{/if}
				<dt class="text-muted-foreground">Adapter</dt>
				<dd>
					{#if reading.adapter}
						{[reading.adapter.vendor, reading.adapter.architecture, reading.adapter.description]
							.filter(Boolean)
							.join(' · ') || 'not named by the browser'}
					{:else}
						not reported by the browser
					{/if}
				</dd>
			</dl>
			{#if reading.adapter?.software}
				<p class="text-destructive" data-testid="perf-software">
					A software adapter ({reading.adapter.softwareBy}): these numbers show only that the
					readout works, and say nothing about a real GPU.
				</p>
			{/if}
		{/if}
		<button
			type="button"
			class="border-border hover:bg-accent focus-visible:ring-ring self-start rounded-md border px-2 py-1 outline-none focus-visible:ring-2"
			onclick={copy}
		>
			Copy readings
		</button>
		{#if told}
			<p role="status" class="text-muted-foreground">{told}</p>
		{/if}
		{#if byHand}
			<textarea
				readonly
				class="border-border bg-background h-32 w-full rounded-md border p-1 font-mono text-[10px]"
				aria-label="The readings, as JSON"
				value={byHand}></textarea>
		{/if}
	</Popover.Content>
</Popover.Root>
