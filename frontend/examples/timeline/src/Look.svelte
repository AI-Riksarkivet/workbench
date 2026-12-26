<script lang="ts">
	/** Two recordings, one at a time, only to be played and looked at: what is pointed at is said above its lane and lit
	 *  in the list, and the page follows the time. */
	import { SpectrogramChoice, Timeline } from '@workbench/timeline';
	import { Button } from '@ui-kit/core/button';
	import { clock } from './clock.ts';
	import { COLOURS, EVENING, KINDS, MORNING, SAMPLES, soundOf, tableOf } from './harbour.ts';
	import MarkList from './MarkList.svelte';

	const DAYS = {
		Morning: {
			src: '/morning.flac',
			marks: MORNING,
			table: tableOf(MORNING),
			sound: soundOf('morning'),
		},
		Evening: {
			src: '/evening.flac',
			marks: EVENING,
			table: tableOf(EVENING),
			sound: soundOf('evening'),
		},
	};
	type Day = keyof typeof DAYS;

	let day = $state<Day>('Morning');
	const { src, marks, table, sound } = $derived(DAYS[day]);
	let selected = $state<number | null>(null);
	let pointed = $state<number | null>(null);
	let time = $state(0);
	let line = $state<ReturnType<typeof Timeline> | null>(null);
	/** Whether the reader shows the spectrogram, and its look, kept in their browser. */
	const choice = new SpectrogramChoice('harbour-spectrogram');
	/** What is heard now. */
	const heard = $derived(
		marks
			.filter(({ start, end }) => start <= time && time < (end ?? start))
			.map(({ name }) => name),
	);

	function show(next: Day): void {
		day = next;
		selected = null;
		time = 0;
	}

	function select(row: number | null): void {
		selected = row;
		const mark = row === null ? undefined : marks[row];
		if (row === null || !mark) return;
		line?.seek(mark.start);
		line?.show(row);
		time = mark.start;
	}
</script>

<main class="bg-background text-foreground flex h-dvh flex-col text-sm">
	<header class="flex h-12 shrink-0 items-center gap-4 px-4">
		<h1 class="font-medium">Two days in the harbour</h1>
		<div class="flex items-center gap-1" role="group" aria-label="Day">
			{#each ['Morning', 'Evening'] as const as one (one)}
				<Button
					variant="ghost"
					size="sm"
					class="aria-pressed:bg-muted"
					aria-pressed={day === one}
					onclick={() => show(one)}>{one}</Button
				>
			{/each}
		</div>
		<nav class="text-muted-foreground ml-auto flex gap-4 text-xs">
			<a class="hover:text-foreground" href="/">Draw marks</a>
			<a class="hover:text-foreground" href="/film.html">A film</a>
		</nav>
	</header>
	<div class="flex min-h-0 flex-1 flex-col gap-4 px-4 pb-4">
		<section class="bg-card border-border rounded-lg border p-2" aria-label="Recording">
			<Timeline
				bind:this={line}
				{src}
				base={SAMPLES}
				{...sound}
				marks={table}
				colours={COLOURS}
				lanes={KINDS}
				{choice}
				{selected}
				onpick={(row) => (selected = row)}
				onpoint={(row) => (pointed = row)}
				ontime={(unit) => (time = unit)}
			>
				{#snippet said({ row })}
					<p class="font-medium">{marks[row]?.name}</p>
					<p class="text-muted-foreground">{marks[row]?.kind}</p>
				{/snippet}
			</Timeline>
		</section>
		<div class="flex w-96 flex-col gap-2">
			<MarkList {marks} base={SAMPLES} {selected} {pointed} onselect={select} />
			<p class="text-muted-foreground px-3 text-xs tabular-nums" data-testid="now">
				{clock(time, SAMPLES)}{heard.length > 0 ? `: ${heard.join(', ')}` : ''}
			</p>
		</div>
	</div>
</main>
