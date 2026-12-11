<script lang="ts">
	// Searchable annotation list — the review queue. Predictions first, highest
	// uncertainty first (the active-learning order), then click to select on canvas.
	// The filter is @riksarkivet/ui's DataTableTextFilter — the same search-icon + input pairing the
	// data/admin list toolbars use (and the only route to @riksarkivet/ui's own Input, which the
	// package does not export directly).
	import { DataTableTextFilter } from '@riksarkivet/ui/data-table';
	import { cn } from '@riksarkivet/ui/utils';
	import { statusDot, statusWord } from './statusStyle.ts';
	import { provenanceOf } from './annotation-rows.ts';
	import type { AnnotatorController } from './controller.svelte.ts';
	import TrackControls from './temporal/TrackControls.svelte';
	import { secondsOf, type TimeBase } from '#lib/media/time/time-base.ts';
	import { formatClockRange } from '#lib/media/time/timeline.ts';

	let { controller }: { controller: AnnotatorController } = $props();

	let filter = $state('');

	// A segment's time range (audio/video rows), its units read in their time base, to the tenth of a second or as
	// fine as its own length needs; null when it has no time span.
	function timeRange(
		tStart: number | null,
		tEnd: number | null,
		base: TimeBase | null,
	): string | null {
		if (tStart == null || tEnd == null || base == null || tEnd <= tStart) return null;
		return formatClockRange(secondsOf(tStart, base), secondsOf(tEnd, base), base.num / base.den, 1);
	}

	// The review order lives on the controller (shared with accept-and-advance); the
	// list only adds its text filter on top.
	const queue = $derived(
		controller.listEntries.filter(({ row: r }) => {
			const q = filter.trim().toLowerCase();
			if (!q) return true;
			return (r.text + ' ' + r.label + ' ' + r.group).toLowerCase().includes(q);
		}),
	);

	/** A track's keyframes and the stretch they cover, as the list says it: `from` and `to` are units of the media's
	 *  time base, the controller's clock (`controller.clockBase`), which the rows are projected in. */
	function trackLine(keyframes: number, from: number, to: number): string {
		const at = (unit: number) => {
			const s = secondsOf(unit, controller.clockBase);
			return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
		};
		return `track · ${keyframes} keyframe${keyframes === 1 ? '' : 's'} · ${at(from)}–${at(to)}`;
	}
</script>

<div class="flex min-h-0 flex-1 flex-col" data-testid="annotation-list">
	<div class="px-3 py-2">
		<DataTableTextFilter bind:value={filter} placeholder="Filter annotations…" class="max-w-none" />
	</div>

	<ul class="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
		{#each queue as { row: r, track } (track ? `track:${track.group}` : r.index)}
			{@const range = track
				? trackLine(track.keyframes.length, track.from, track.to)
				: timeRange(r.tStart, r.tEnd, r.timeBase)}
			{@const made = provenanceOf(r)}
			<li>
				<button
					class={cn(
						'hover:bg-muted/60 flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors',
						(controller.selectedIndex === r.index || controller.selectedSet.has(r.index)) &&
							'bg-primary/10 ring-primary/40 ring-1',
					)}
					onclick={(e) =>
						e.shiftKey || e.metaKey || e.ctrlKey
							? controller.toggleSelect(r.index)
							: controller.select(r.index)}
				>
					{#if track}
						<!-- A track's number on its class's colour: two objects of one class told apart at a glance. -->
						<span
							class="mt-0.5 inline-flex h-4 min-w-6 shrink-0 items-center justify-center rounded-sm px-1 font-mono text-xs leading-none text-white tabular-nums"
							style:background-color={controller.classColour.get(track.label) ?? '#64748b'}
							aria-hidden="true"
							data-testid="track-number">{controller.trackNumbers.get(track.group)}</span
						>
					{:else}
						<span
							class={cn(
								'mt-1 size-2.5 shrink-0 rounded-sm',
								!r.label && 'border-muted-foreground border border-dashed',
							)}
							style:background-color={r.label
								? (controller.classColour.get(r.label) ?? undefined)
								: undefined}
							title={r.label || 'no class'}
							aria-hidden="true"
						></span>
					{/if}
					<!-- One primary line at text-sm, meta beneath at text-xs: the same two-step scale the
					     data and admin lists use. -->
					<span class="min-w-0 flex-1">
						<span class="flex items-center justify-between gap-2">
							<span
								class={cn(
									'truncate text-sm',
									!r.label &&
										!(r.shape === 'text' && r.parentId === '') &&
										'text-muted-foreground italic',
								)}
								>{track
									? controller.trackName(track.group)
									: r.label ||
										(r.shape === 'text' && r.parentId === ''
											? 'Text'
											: controller.allowsUnlabelled
												? r.shape || 'annotation'
												: 'No class yet')}</span
							>
							<span
								class={cn('size-2 shrink-0 rounded-full', statusDot(r.status))}
								title={statusWord(r.status)}
							></span>
							{#if r.status === 'rejected'}
								<!-- Turned down: said in words, since it is left out of what is published. -->
								<span
									class="text-muted-foreground shrink-0 text-xs"
									title={statusWord(r.status)}
									data-testid="not-published">rejected · not published</span
								>
							{/if}
							{#if r.uncertainty != null}
								<span
									class="text-muted-foreground shrink-0 text-xs tabular-nums"
									title="uncertainty"
								>
									{r.uncertainty.toFixed(2)}
								</span>
							{/if}
						</span>
						{#if range}
							<span
								class="text-muted-foreground block font-mono text-xs tabular-nums"
								title={track ? 'the track’s keyframes' : 'segment time'}
								data-testid={track ? 'track-entry' : undefined}
							>
								{range}
							</span>
						{/if}
						{#if r.text}
							<span class="text-muted-foreground block truncate text-xs">{r.text}</span>
						{/if}
						{#if made}
							<!-- Which model made it, at which version and score: shown kept or still proposed. -->
							<span
								class="text-muted-foreground block truncate font-mono text-xs tabular-nums"
								title="made by a model: its name, version and score"
								data-testid="annotation-made-by">{made}</span
							>
						{/if}
					</span>
				</button>
				{#if track}
					<TrackControls {controller} {track} class="pr-2 pb-1 pl-10" />
				{/if}
			</li>
		{:else}
			<li class="text-muted-foreground px-3 py-6 text-center text-sm">No annotations</li>
		{/each}
	</ul>
</div>
