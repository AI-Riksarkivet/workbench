<script lang="ts">
	/** Two films, one at a time, shown frame by frame with their time line under them, where a drag marks a stretch: the
	 *  picture, the time line and the page's own buttons share what plays them. */
	import { Playback } from '@workbench/timeline';
	import { EditableTimeline, type MarkTime } from '@workbench/timeline/edit';
	import { FilmPicture } from '@workbench/timeline/film';
	import { Button } from '@ui-kit/core/button';
	import {
		COLOURS,
		CROSSING,
		FRAMES,
		KINDS,
		RETURN,
		soundOf,
		tableOf,
		type Mark,
	} from './harbour.ts';

	const FILMS = { crossing: 'The way out', return: 'The way back' };
	type Film = keyof typeof FILMS;

	const playback = new Playback({ base: () => FRAMES });
	let film = $state<Film>('crossing');
	let marks = $state.raw<Record<Film, readonly Mark[]>>({ crossing: CROSSING, return: RETURN });
	const { waveform } = $derived(soundOf(film));
	const table = $derived(tableOf(marks[film]));
	let selected = $state<number | null>(null);
	let frame = $state(0);
	let line = $state<ReturnType<typeof EditableTimeline> | null>(null);

	function show(next: Film): void {
		film = next;
		selected = null;
	}

	function draw({ start, end, lane }: MarkTime & { lane: string }): void {
		marks = { ...marks, [film]: [...marks[film], { kind: lane, name: lane, start, end }] };
		selected = marks[film].length - 1;
	}

	function change(row: number, to: MarkTime): void {
		marks = {
			...marks,
			[film]: marks[film].map((mark, i) => (i === row ? { ...mark, ...to } : mark)),
		};
	}

	function first(): void {
		const [mark] = marks[film];
		if (!mark) return;
		line?.seek(mark.start);
		line?.show(0);
		frame = mark.start;
	}
</script>

<main class="bg-background text-foreground flex h-dvh flex-col text-sm">
	<header class="flex h-12 shrink-0 items-center gap-4 px-4">
		<h1 class="font-medium">The crossing</h1>
		<div class="flex items-center gap-1" role="group" aria-label="Film">
			{#each ['crossing', 'return'] as const as one (one)}
				<Button
					variant="ghost"
					size="sm"
					class="aria-pressed:bg-muted"
					aria-pressed={film === one}
					onclick={() => show(one)}>{FILMS[one]}</Button
				>
			{/each}
		</div>
		<div class="flex items-center gap-1">
			<Button variant="ghost" size="sm" onclick={first}>First mark</Button>
			<Button variant="ghost" size="sm" onclick={() => playback.transport?.step(1)}>
				Next frame
			</Button>
		</div>
		<p class="text-muted-foreground tabular-nums" data-testid="now">Frame {frame}</p>
		<nav class="text-muted-foreground ml-auto flex gap-4 text-xs">
			<a class="hover:text-foreground" href="/">Draw marks</a>
			<a class="hover:text-foreground" href="/look.html">Only look</a>
		</nav>
	</header>
	<section
		class="bg-card border-border mx-4 mb-4 flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border"
		aria-label="Film"
	>
		<FilmPicture
			{playback}
			src={`/${film}.webm`}
			label="A boat crossing the harbour"
			keyboard
			class="min-h-0 flex-1"
		/>
		<EditableTimeline
			bind:this={line}
			{playback}
			noun="film"
			{waveform}
			marks={table}
			colours={COLOURS}
			lanes={KINDS}
			draw="stretch"
			{selected}
			ondraw={draw}
			onchange={change}
			onselect={(row) => (selected = row)}
			ontime={(unit) => (frame = unit)}
			class="p-2"
		/>
	</section>
</main>
