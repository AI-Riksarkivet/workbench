<script lang="ts">
	import type { DiarTurns } from '@workbench/explorer-api';
	import { fmtTime } from '#lib/explore/utils.ts';
	import { holds } from '@workbench/timeline/clock';
	import { speakerRanks, speakerToken } from '#lib/media/time/speakers.ts';

	type Props = {
		/** The document's turns as the answer's columns. */
		turns: DiarTurns;
		currentTime: number;
		duration: number;
		/** The playing segment's [start,end]; when scope='segment' the timeline zooms to it. */
		segmentStart?: number;
		segmentEnd?: number;
		onSeek: (t: number) => void;
		/** What one item of the dataset is called (`mediaNoun`): the whole-item scope names it. */
		noun?: string;
	};
	let {
		turns,
		currentTime,
		duration,
		segmentStart,
		segmentEnd,
		onSeek,
		noun = 'recording',
	}: Props = $props();
	const Noun = $derived(noun.charAt(0).toUpperCase() + noun.slice(1));

	// Zoom: 'segment' = just the playing segment (compact — a segment has 1–3 speakers);
	// 'whole' = the whole item (every speaker).
	let scope = $state<'segment' | 'whole'>('segment');
	const canSegment = $derived(
		segmentStart != null && segmentEnd != null && segmentEnd > segmentStart,
	);

	const win = $derived.by(() => {
		if (scope === 'segment') {
			// Same condition as canSegment, restated so TS narrows via locals (no `as`).
			const lo = segmentStart;
			const hi = segmentEnd;
			if (lo != null && hi != null && hi > lo) return { lo, hi };
		}
		return { lo: 0, hi: Math.max(duration, 0.001) };
	});
	const span = $derived(Math.max(0.001, win.hi - win.lo));

	// Every speaker ranked by how long they speak — the STABLE colour basis the strip and the canvas share, so a speaker
	// keeps its colour no matter which lanes are currently shown.
	const ranks = $derived(speakerRanks(turns));
	// Lanes = only speakers with a turn in the VISIBLE window — keeps it compact
	// (Segment scope shows the 1–3 people in this segment; the whole scope shows everyone).
	// The turns the lanes list: one object for each turn in the visible window, built from the turns' columns.
	const shown = $derived.by(() => {
		const out: { at: number; speaker: string; start: number; end: number }[] = [];
		for (let at = 0; at < turns.length; at++) {
			const start = turns.start[at] ?? 0;
			const end = turns.end[at] ?? 0;
			if (end > win.lo && start < win.hi)
				out.push({ at, speaker: turns.speaker[at] ?? '', start, end });
		}
		return out;
	});
	const speakers = $derived([...new Set(shown.map((t) => t.speaker))]);

	const colorOf = (spk: string): string => `var(${speakerToken(ranks.get(spk) ?? -1)})`;

	const activeSpeaker = $derived.by(() => {
		for (let at = 0; at < turns.length; at++)
			if (holds({ start: turns.start[at] ?? 0, end: turns.end[at] ?? 0 }, currentTime))
				return turns.speaker[at] ?? null;
		return null;
	});

	const pct = (t: number): number => Math.min(100, Math.max(0, ((t - win.lo) / span) * 100));
	const playFrac = $derived((currentTime - win.lo) / span);
	const playInWin = $derived(playFrac >= 0 && playFrac <= 1);

	const seekFromEvent = (e: MouseEvent, lane: HTMLElement) => {
		const rect = lane.getBoundingClientRect();
		if (rect.width <= 0) return;
		const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
		onSeek(win.lo + frac * span);
	};
</script>

{#if duration > 0 && turns.length > 0}
	<div class="flex flex-col gap-0.5 p-1.5" role="group" aria-label="Speaker timeline">
		<div class="text-muted-foreground mb-0.5 flex items-center gap-2 text-xs">
			<div class="border-border inline-flex overflow-hidden rounded-md border">
				<button
					type="button"
					onclick={() => (scope = 'segment')}
					aria-pressed={scope === 'segment'}
					disabled={!canSegment}
					class="px-1.5 py-0.5 transition-colors disabled:opacity-40 {scope === 'segment'
						? 'bg-secondary text-foreground'
						: 'hover:bg-muted hover:text-foreground'}"
				>
					Segment
				</button>
				<button
					type="button"
					onclick={() => (scope = 'whole')}
					aria-pressed={scope === 'whole'}
					class="border-border border-l px-1.5 py-0.5 transition-colors {scope === 'whole'
						? 'bg-secondary text-foreground'
						: 'hover:bg-muted hover:text-foreground'}"
				>
					{Noun}
				</button>
			</div>
			<span class="tabular-nums">
				{fmtTime(win.lo)} – {fmtTime(win.hi)} · {scope === 'segment'
					? 'current segment'
					: `whole ${noun}`}
			</span>
		</div>

		{#each speakers as speaker (speaker)}
			{@const c = colorOf(speaker)}
			{@const isActiveLane = speaker === activeSpeaker}
			<div class="flex items-center gap-2">
				<div class="flex w-20 shrink-0 items-center gap-1 text-xs font-medium">
					<span class="size-1.5 shrink-0 rounded-sm" style:background-color={c}></span>
					<span class="truncate {isActiveLane ? 'text-foreground' : 'text-muted-foreground'}">
						{speaker}
					</span>
				</div>
				<div
					class="bg-secondary/40 relative h-3 w-full overflow-x-hidden rounded-sm {isActiveLane
						? 'ring-primary/50 ring-1'
						: ''}"
					role="presentation"
					onclick={(e) => seekFromEvent(e, e.currentTarget)}
				>
					{#each shown as t (t.at)}
						{#if t.speaker === speaker}
							{@const left = pct(t.start)}
							{@const isCurrent = holds(t, currentTime)}
							<button
								type="button"
								title={`${speaker} · ${fmtTime(t.start)} → ${fmtTime(t.end)}`}
								aria-label={`${speaker} from ${fmtTime(t.start)} to ${fmtTime(t.end)}`}
								onclick={(e) => {
									e.stopPropagation();
									onSeek(t.start);
								}}
								class="absolute top-0 h-full cursor-pointer rounded-sm transition-colors hover:brightness-110 {isCurrent
									? 'ring-primary ring-1'
									: ''}"
								style:background-color={c}
								style="left: {left}%; width: {Math.max(0.4, pct(t.end) - left)}%;"
							></button>
						{/if}
					{/each}
					{#if playInWin}
						<div
							class="bg-primary pointer-events-none absolute top-0 z-10 h-full w-0.5"
							style="left: {playFrac * 100}%;"
						></div>
					{/if}
				</div>
			</div>
		{/each}
	</div>
{/if}
