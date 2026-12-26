<script lang="ts">
	/** A film shown frame by frame, with its time line under it: the picture and the time line share what plays it. */
	import { Playback, Timeline } from '@workbench/timeline';
	import { FilmPicture } from '@workbench/timeline/film';
	import { COLOURS, CROSSING, FRAMES, soundOf, tableOf } from './harbour.ts';

	const playback = new Playback({ base: () => FRAMES });
	const { waveform } = soundOf('crossing');
	const table = tableOf(CROSSING);
	let selected = $state<number | null>(null);
	let frame = $state(0);
</script>

<main class="bg-background text-foreground flex h-dvh flex-col text-sm">
	<header class="flex h-12 shrink-0 items-center gap-4 px-4">
		<h1 class="font-medium">The crossing</h1>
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
			src="/crossing.webm"
			label="A boat crossing the harbour"
			keyboard
			class="min-h-0 flex-1"
		/>
		<Timeline
			{playback}
			noun="film"
			{waveform}
			marks={table}
			colours={COLOURS}
			{selected}
			onpick={(row) => (selected = row)}
			ontime={(unit) => (frame = unit)}
			class="p-2"
		/>
	</section>
</main>
