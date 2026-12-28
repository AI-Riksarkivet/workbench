<script lang="ts">
	// The transport of a recording or a video: play and pause, one scrubber, the clock, the playback speed and the
	// volume. Controlled: every value is the media element's own, bound by the holder (`bind:paused`, ...) and passed in
	// here bound again, so a press here is a change on the element and nothing is kept twice; the playhead is only read,
	// and a seek is the holder's to make (`onseek`). What the recording holds over time (its waveform, segments, regions) is the time strip's above it
	// (`TimeStrip.svelte`).
	import type { Snippet } from 'svelte';
	import { Pause, Play, Volume1, Volume2, VolumeX } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Slider } from '@ui-kit/core/slider';
	import { cn } from '@ui-kit/core/utils';
	import {
		formatClock,
		formatFrameClock,
		SCRUB_STEPS,
		scrubPosition,
		scrubTime,
	} from '../clock.ts';

	let {
		currentTime = 0,
		duration,
		paused = $bindable(true),
		volume = $bindable(1),
		muted = $bindable(false),
		playbackRate = $bindable(1),
		ready = true,
		noun = 'recording',
		fps = null,
		clip = null,
		compact = false,
		onseek,
		onskip,
		actions,
		class: className,
	}: {
		currentTime?: number;
		/** The recording's length in seconds; 0 (or NaN) while it is not yet known. */
		duration: number;
		/** Whether the element has a source to play. */
		ready?: boolean;
		paused?: boolean;
		volume?: number;
		muted?: boolean;
		playbackRate?: number;
		/** What the recording is called, for the controls' names ("Seek in the recording"). */
		noun?: string;
		/** The video's frame rate: the clock then reads to the frame, with the frame's number (labeling a video). */
		fps?: number | null;
		/** The stretch the item is about: the scrubber spans it until the reader asks for the whole recording. */
		clip?: { start: number; end: number } | null;
		/** One row: the scrubber between the play button and the clock and the volume, for a panel with little height. */
		compact?: boolean;
		/** A seek the scrubber asks for, within the length: the holder's to make on its element, past what the element
		 *  states (`seek.ts` `seekThrough`), never by `currentTime`, which the element would cut at that. */
		onseek: (t: number) => void;
		/** A step of so many seconds the scrubber's keys ask for, back where negative: the holder's to make from its
		 *  element's own clock, which a seek moves at once while `currentTime` waits for the element to say so. */
		onskip: (seconds: number) => void;
		/** Controls at the end of the bar (fullscreen, a track's keyframe steps). */
		actions?: Snippet;
		class?: string;
	} = $props();

	const known = $derived(Number.isFinite(duration) && duration > 0);
	const length = $derived(known ? duration : 0);

	/** Whether the scrubber spans the whole recording rather than the item's stretch of it. */
	let whole = $state(false);
	/** What the scrubber spans: the clip (held inside the recording) unless the reader asked for the whole. */
	const span = $derived.by(() => {
		if (whole || !clip || !known) return { start: 0, end: length };
		const start = Math.min(Math.max(0, clip.start), length);
		const end = Math.min(Math.max(start, clip.end), length);
		return end > start ? { start, end } : { start: 0, end: length };
	});
	const clipped = $derived(span.start > 0 || span.end < length);
	/** The playhead to the frame, while a frame rate is given. */
	const framed = $derived(fps && fps > 0 ? formatFrameClock(currentTime, fps, length) : null);

	const SPEEDS = [1, 1.25, 1.5, 2, 0.5, 0.75];
	const nextSpeed = $derived(SPEEDS[(SPEEDS.indexOf(playbackRate) + 1) % SPEEDS.length] ?? 1);
	const speedLabel = (rate: number): string => `${rate}×`;

	const silent = $derived(muted || volume === 0);
	/** What the sound button does, and its key, which the holder takes in its own table of keys: mutes, or lets it sound,
	 *  turned all the way up where the volume was at 0. */
	export function toggleMute(): void {
		const mute = !silent;
		if (volume === 0) volume = 1;
		muted = mute;
	}

	function seek(t: number): void {
		if (!known) return;
		onseek(Math.min(length, Math.max(0, t)));
	}

	/** The scrubber's keys step in seconds, as players do, never in its positions: an arrow five, a page a minute. Home
	 *  and End are the slider's own, the start and the end. */
	const STEP = 5;
	const PAGE = 60;
	function onScrubKeys(e: KeyboardEvent): void {
		const delta =
			e.key === 'ArrowRight' || e.key === 'ArrowUp'
				? STEP
				: e.key === 'ArrowLeft' || e.key === 'ArrowDown'
					? -STEP
					: e.key === 'PageUp'
						? PAGE
						: e.key === 'PageDown'
							? -PAGE
							: null;
		if (delta === null) return;
		e.preventDefault();
		e.stopPropagation();
		if (known) onskip(delta);
	}
</script>

<div
	class={cn('@container flex flex-col', compact ? 'px-2 py-1' : 'gap-1.5 px-3 py-2', className)}
	role="group"
	aria-label="Playback"
	data-testid="media-transport"
>
	<!-- The keys are taken in the capture phase, before the slider's own, so an arrow is five seconds. The slider's
	     value is a position of a fixed number over the length (`SCRUB_STEPS`), whatever the length is; its value text
	     says the time. -->
	{#snippet scrubber()}
		<div
			class="min-w-0 flex-1 px-0.5"
			onkeydowncapture={onScrubKeys}
			role="presentation"
			data-testid="scrubber"
			data-span={`${span.start.toFixed(2)}-${span.end.toFixed(2)}`}
		>
			<Slider
				value={scrubPosition(currentTime - span.start, span.end - span.start)}
				min={0}
				max={SCRUB_STEPS}
				step={1}
				disabled={!known}
				trackClass="h-2"
				aria-label={clipped ? `Seek in the item's stretch of the ${noun}` : `Seek in the ${noun}`}
				aria-valuetext={`${formatClock(currentTime)} of ${formatClock(length)}`}
				onValueChange={(position) => seek(span.start + scrubTime(position, span.end - span.start))}
			/>
		</div>
	{/snippet}
	{#if !compact}{@render scrubber()}{/if}
	<div class="flex items-center gap-1">
		<Button
			variant="ghost"
			size="icon-sm"
			aria-label={paused ? 'Play' : 'Pause'}
			title={paused ? 'Play (Space)' : 'Pause (Space)'}
			disabled={!known || !ready}
			onclick={() => (paused = !paused)}
		>
			{#if paused}
				<Play class="size-4 fill-current" />
			{:else}
				<Pause class="size-4 fill-current" />
			{/if}
		</Button>
		<span
			class="text-muted-foreground px-1 text-xs whitespace-nowrap tabular-nums"
			data-testid="clock"
		>
			<span class="text-foreground">{framed ? framed.clock : formatClock(currentTime)}</span>
			<span aria-hidden="true">/</span><span class="sr-only">of</span>
			{formatClock(length)}
			{#if framed}<span class="ml-1" data-testid="clock-frame">frame {framed.frame}</span>{/if}
		</span>
		{#if compact}{@render scrubber()}{:else}<span class="flex-1"></span>{/if}
		{#if clip && known}
			<!-- The scrubber spans the item's stretch; the whole recording is one press away. -->
			<Button
				variant={whole ? 'secondary' : 'ghost'}
				size="xs"
				aria-pressed={whole}
				title={whole
					? `The scrubber spans the whole ${noun}: press to span the item's stretch`
					: `The scrubber spans the item's stretch: press to span the whole ${noun}`}
				data-testid="scrub-whole"
				onclick={() => (whole = !whole)}
			>
				{whole ? `Whole ${noun}` : 'Item only'}
			</Button>
		{/if}
		<Button
			variant="ghost"
			size="xs"
			class="min-w-10 tabular-nums"
			aria-label={`Playback speed ${speedLabel(playbackRate)}; change to ${speedLabel(nextSpeed)}`}
			title="Playback speed"
			onclick={() => (playbackRate = nextSpeed)}
		>
			{speedLabel(playbackRate)}
		</Button>
		<Button
			variant="ghost"
			size="icon-sm"
			aria-label={silent ? 'Unmute' : 'Mute'}
			aria-pressed={silent}
			title={silent ? 'Unmute (M)' : 'Mute (M)'}
			onclick={toggleMute}
		>
			{#if silent}
				<VolumeX class="size-4" />
			{:else if volume < 0.5}
				<Volume1 class="size-4" />
			{:else}
				<Volume2 class="size-4" />
			{/if}
		</Button>
		<!-- The volume slider where the bar has room for it; mute is always there. -->
		<div class="hidden w-20 @xs:block">
			<Slider
				value={silent ? 0 : volume}
				min={0}
				max={1}
				step={0.05}
				aria-label="Volume"
				aria-valuetext={`${Math.round((silent ? 0 : volume) * 100)}%`}
				onValueChange={(v) => {
					volume = v;
					muted = v === 0;
				}}
			/>
		</div>
		{@render actions?.()}
	</div>
</div>
