<script lang="ts" module>
	import type { Mark } from './marks.ts';
	import type { Grip, StripHit } from './strip/strip.ts';
	import type { TimeBase } from './time-base.ts';

	/** What a hand on the time line goes by: what stands now. */
	export interface HandAt {
		marks: readonly Mark[];
		base: TimeBase;
		duration: number;
		/** The playhead, in seconds. */
		playhead: number;
		/** The unit of the base nearest `seconds`: for a video, the frame shown then. */
		unitOf: (seconds: number) => number;
		/** The seconds so many CSS pixels last. */
		secondsIn: (px: number) => number;
		/** The mark under a place, by its row, and the lane a place is on. */
		markAt: (hit: StripHit) => number | null;
		laneOf: (hit: StripHit) => string | null;
		/** Puts the playhead at so many seconds, as a press that is no mark's does. */
		goTo: (seconds: number) => void;
	}

	/** What a press and a key do beside reading: `EditableTimeline`'s (`./edit`), which draws and changes marks. */
	export interface Hand {
		/** The marks as the hand has them now. */
		drawn: (marks: readonly Mark[]) => readonly Mark[];
		/** Whether it took the press; what it did not is read as ever. */
		onpointer: (
			kind: 'down' | 'move' | 'up' | 'cancel',
			hit: StripHit,
			event: PointerEvent,
			at: HandAt,
		) => boolean;
		onkey: (event: KeyboardEvent, at: HandAt) => boolean;
		/** What a press on `hit` would do, for the pointer to show. */
		grip: (hit: StripHit, at: HandAt) => Grip | null;
	}
</script>

<script lang="ts">
	/**
	 * A recording's time line, whole: its sound, its waveform and spectrogram, the app's marks on lanes under them, and
	 * its transport. An app gives it addresses and Arrow tables and is told the time, what is pointed at and what is
	 * pressed; what is on its way, what failed and Try again are said here.
	 */
	import { controlTakes } from '@workbench/keys/owner';
	import { pressed } from '@workbench/keys';
	import { Button } from '@ui-kit/core/button';
	import PointerCard from '@workbench/gpu/PointerCard.svelte';
	import { rgba } from '@workbench/gpu/css-color';
	import { Rows } from '@workbench/arrow/rows';
	import type { Table } from 'apache-arrow';
	import { untrack, type Snippet } from 'svelte';
	import type { Answer } from './answer.ts';
	import { mediaLength } from './clock.ts';
	import { markBeside, markRows, marksOf } from './marks.ts';
	import { reading, refused, type Source } from './reading.svelte.ts';
	import { soundNotes } from './sound-notes.ts';
	import { SpectrogramChoice } from './spectrogram/choice.svelte.ts';
	import { planOf, tileOf, type SpectrogramTile } from './spectrogram/spectrogram.ts';
	import { namedRegions } from './strip/region-rows.ts';
	import type { TilesNote } from './strip/strip.ts';
	import { STRIP_KEYS } from './strip/strip-keys.ts';
	import StripNotes from './strip/StripNotes.svelte';
	import StripZoom from './strip/StripZoom.svelte';
	import { presentedFrames } from './strip/ticker.ts';
	import TimeStrip from './strip/TimeStrip.svelte';
	import { wholeView } from './strip/view.ts';
	import { MICROSECONDS, nearestUnit, secondsOf, unitAt } from './time-base.ts';
	import { Telling } from './telling.ts';
	import { TIMELINE_KEYS } from './timeline-keys.ts';
	import { ElementTransport } from './transport/element-transport.svelte.ts';
	import MediaTransport from './transport/MediaTransport.svelte';
	import { Playback } from './transport/playback.svelte.ts';
	import Sound from './transport/Sound.svelte';
	import { peaksOf, waveformOf } from './waveform/peaks.ts';

	let {
		src,
		base = MICROSECONDS,
		playback,
		waveform = null,
		spectrogram = null,
		marks = null,
		lanes: named = [],
		colours = new Map(),
		selected = null,
		onpick,
		onpoint,
		said,
		ontime,
		choice = new SpectrogramChoice(),
		noun = 'recording',
		label = `Time line of the ${noun}`,
		hand,
		class: className,
	}: {
		/** The recording's address, played by an element of the time line's own; or `playback`. */
		src?: string;
		/** What the marks' times, and the time told, are whole numbers of; `playback` says its own. */
		base?: TimeBase;
		/** What plays the media, where the app has its element or its film's picture elsewhere on the page. This or `src`, for
		 *  as long as the time line stands. */
		playback?: Playback;
		/** The waveform's levels (the README says the columns), or what fetches them; without one there is no lane. */
		waveform?: Source | null;
		/** The spectrogram's plan and what reads one of its tiles; without one there is no lane. */
		spectrogram?: {
			plan: Source;
			tile: (level: number, tile: number, signal: AbortSignal) => Promise<Table>;
		} | null;
		/** The app's marks, a row each, or what fetches them. */
		marks?: Source | null;
		/** The lanes, in the order they stand in, shown whether a mark is on them or not; those only the marks name come after,
		 *  in the order met. */
		lanes?: readonly string[];
		/** Each label's colour, any CSS colour; the empty name's is that of one not named here. */
		colours?: ReadonlyMap<string, string>;
		/** The row of the mark selected: the app's to say. */
		selected?: number | null;
		/** A mark was pressed or reached by its key, or null for a press on a lane beside them all; without this none can be. */
		onpick?: (row: number | null) => void;
		/** The row of the mark pointed at, null once there is none. */
		onpoint?: (row: number | null) => void;
		/** What is said of the mark pointed at, in a card above its lane. */
		said?: Snippet<[Mark]>;
		/** The unit the playhead is on, as it plays and as the reader moves it; not where the app sent it (`seek`). */
		ontime?: (unit: number) => void;
		/** Whether the spectrogram is shown and how it looks, the reader's; kept in their browser where it has a key. */
		choice?: SpectrogramChoice;
		/** What the media is called, for the controls' names. */
		noun?: string;
		label?: string;
		/** What a press and a key do beside reading (`./edit`'s to give). */
		hand?: Hand;
		class?: string;
	} = $props();

	/** What plays the media when the time line is made: the app's, or one of its own for `src`. */
	const standing = untrack(() => playback) ?? new Playback({ base: () => base });
	const owned = standing !== untrack(() => playback);
	if (owned) standing.transport = new ElementTransport(standing, 'audio');
	const playing = $derived(playback ?? standing);
	const units = $derived(playing.base());
	$effect(() => {
		void src;
		if (owned) untrack(() => standing.begin());
	});

	// ── what the app gives ──
	const waveRead = reading(
		() => (void src, waveform),
		(rows) => {
			const peaks = peaksOf(rows);
			return peaks && waveformOf(peaks);
		},
		'it is no waveform this time line can draw',
	);
	const planRead = reading(
		() => (void src, choice.shown ? spectrogram?.plan : null),
		planOf,
		'it is no spectrogram this time line can draw',
	);
	const markRead = reading(
		() => (void src, marks),
		marksOf,
		'their table has no column time_start',
	);
	const good = <T>(answer: Answer<T> | undefined): T | null => (answer?.ok ? answer.data : null);
	const wave = $derived(good(waveRead.current));
	const plan = $derived(good(planRead.current));
	const notes = $derived(
		soundNotes(waveRead.current, spectrogram && choice.shown ? planRead.current : null, noun),
	);
	const readTile = $derived.by(() => {
		const tile = spectrogram?.tile;
		if (!tile) return;
		return async (
			level: number,
			at: number,
			signal: AbortSignal,
		): Promise<Answer<SpectrogramTile>> => {
			try {
				const data = tileOf(new Rows(await tile(level, at, signal)));
				return data
					? { ok: true, data }
					: { ok: false, status: 502, detail: 'it is no tile this time line can draw' };
			} catch (error) {
				return refused(error);
			}
		};
	});

	/** What failed, each said in words, all asked for again by the one Try again. */
	const failed = $derived(
		[
			playing.failed && {
				said: `The ${noun} could not be played.`,
				again: () => playing.retry(),
			},
			// The lanes say what failed of the sound.
			waveRead.current?.ok === false && { said: null, again: waveRead.again },
			planRead.current?.ok === false && { said: null, again: planRead.again },
			markRead.current?.ok === false && {
				said: `The marks could not be read: ${markRead.current.detail}`,
				again: markRead.again,
			},
		].filter((failure) => failure !== false),
	);

	// ── the axis ──
	const duration = $derived(mediaLength(playing.stated, wave));
	$effect(() => void (playing.length = duration));
	let strip = $state<ReturnType<typeof TimeStrip> | null>(null);
	let bar = $state<ReturnType<typeof MediaTransport> | null>(null);
	let view = $state(wholeView(0));
	let [closest, whole] = $state([false, true]);
	let tilesNote = $state<TilesNote | null>(null);
	/** The length the view was last fitted to: 0 before a recording has one. */
	let fitted = 0;
	// The whole recording until the reader takes the view elsewhere, also where its length is told in two steps.
	$effect(() => {
		const length = duration;
		const { start, end } = untrack(() => view);
		if (length === 0 || fitted === 0 || end - start >= fitted * 0.99) view = wholeView(length);
		fitted = length;
	});
	$effect(() => {
		const on = playing;
		on.onplaced = (seconds, stopped) => strip?.reveal(seconds, stopped);
		return () => (on.onplaced = null);
	});
	const video = $derived(playing.media instanceof HTMLVideoElement || playing.framed);
	const unitOf = (seconds: number): number =>
		video ? unitAt(seconds, units) : nearestUnit(seconds, units);

	// ── the marks ──
	const held = $derived(good(markRead.current) ?? []);
	const placed = $derived(hand?.drawn(held) ?? held);
	/** None before the recording they are on has a length; their lanes stand meanwhile, so nothing under them moves. */
	const drawn = $derived(duration > 0 ? placed : []);
	const lanes = $derived.by(() => {
		const all = markRows(placed, units, (css) => rgba(css, 1), colours, {
			edges: hand !== undefined,
			lanes: named,
		});
		return duration > 0
			? all
			: { ...all, named: [], rows: all.rows.map((row) => ({ ...row, spans: [], markers: [] })) };
	});
	const labels = $derived(new Map(drawn.map((mark) => [mark.row, mark.label])));
	/** The row under the pointer, of these marks on this recording: another's of that number is not pointed at. */
	let hover = $derived.by<{ row: number; x: number } | null>(() => {
		void markRead.current;
		void playing.recording;
		return null;
	});
	const pointed = $derived(
		hover === null ? null : (drawn.find(({ row }) => row === hover?.row) ?? null),
	);
	/** The most a card is high, in pixels. */
	const CARD_ROOM = 400;
	/** The strip's row a mark is on. */
	const laneRow = ({ row }: Mark): string => lanes.rowOf(row);
	const pointedRow = $derived(pointed?.row ?? null);
	let toldPoint: number | null = null;
	$effect(() => {
		const row = pointedRow;
		if (row === toldPoint) return;
		toldPoint = row;
		untrack(() => onpoint?.(row));
	});

	// ── the time ──
	const telling = new Telling();
	$effect(() => {
		const { unit, paused } = playing;
		if (telling.at(unit, paused)) untrack(() => ontime?.(unit));
	});

	/** The reader puts the playhead at `seconds`: the app is told. */
	function goTo(seconds: number): void {
		telling.moved();
		playing.transport?.seek(playing.clamp(seconds));
	}
	/** Puts the playhead on `unit` of the base. */
	export function seek(unit: number): void {
		telling.send(unit);
		playing.transport?.seekUnit(unit);
	}
	export function play(): void {
		playing.transport?.play();
	}
	export function pause(): void {
		playing.media?.pause();
	}
	/** Zooms by `factor`, above 1 closer, about the playhead. */
	export function zoomBy(factor: number): void {
		strip?.zoomBy(factor, playing.currentTime);
	}
	export function showWhole(): void {
		strip?.showWhole();
	}
	/** Brings the mark of `row` into view whole, at the zoom there is where it fits. */
	export function show(row: number): void {
		const mark = drawn.find((one) => one.row === row);
		if (mark) strip?.show(secondsOf(mark.start, units), secondsOf(mark.end ?? mark.start, units));
	}

	// ── the hand ──
	const now = (): HandAt => ({
		marks: held,
		base: units,
		duration,
		playhead: playing.currentTime,
		unitOf,
		secondsIn: (px) => strip?.secondsIn(px) ?? 0,
		markAt: lanes.markAt,
		laneOf: (hit) => (hit.area === 'row' ? lanes.laneOf(hit.row) : null),
		goTo,
	});
	function onpointer(
		kind: 'down' | 'move' | 'up' | 'cancel',
		hit: StripHit,
		event: PointerEvent,
	): boolean {
		if (kind === 'down') telling.moved();
		if (hand?.onpointer(kind, hit, event, now())) return true;
		if (kind !== 'down') return false;
		const row = lanes.markAt(hit);
		if (onpick && hit.area === 'row') onpick(row);
		if (row === null) return false;
		if (hit.area === 'row' && hit.marker) playing.transport?.seekUnit(hit.marker.t);
		else goTo(hit.t);
		return true;
	}

	const grip = (hit: StripHit): Grip | null =>
		hand ? hand.grip(hit, now()) : onpick && lanes.markAt(hit) !== null ? 'pointer' : null;

	function onkeydown(e: KeyboardEvent): void {
		if (e.defaultPrevented || controlTakes(e)) return;
		// Space on a button presses it.
		if (e.key === ' ' && e.target instanceof HTMLButtonElement) return;
		if (hand?.onkey(e, now())) return e.preventDefault();
		if (duration === 0) return;
		const back = e.key === 'ArrowLeft' ? -1 : 1;
		const by = (seconds: number): void => {
			telling.moved();
			playing.transport?.skip(seconds);
		};
		if (pressed(e, STRIP_KEYS.zoomIn)) zoomBy(1.5);
		else if (pressed(e, STRIP_KEYS.zoomOut)) zoomBy(1 / 1.5);
		else if (pressed(e, STRIP_KEYS.whole)) showWhole();
		else if (pressed(e, TIMELINE_KEYS.play)) {
			if (playing.paused) play();
			else pause();
		} else if (pressed(e, TIMELINE_KEYS.mute)) bar?.toggleMute();
		else if (pressed(e, TIMELINE_KEYS.second)) by(back);
		else if (pressed(e, TIMELINE_KEYS.step)) {
			if (video) {
				telling.moved();
				playing.transport?.step(back);
			} else by(back / 10);
		} else if (pressed(e, TIMELINE_KEYS.next) || pressed(e, TIMELINE_KEYS.previous)) {
			const next = markBeside(
				held,
				selected,
				pressed(e, TIMELINE_KEYS.next) ? 1 : -1,
				unitOf(playing.currentTime),
			);
			if (next === null) return;
			onpick?.(next.row);
			telling.moved();
			playing.transport?.seekUnit(next.start);
			show(next.row);
		} else return;
		e.preventDefault();
	}
</script>

<!-- The keys are taken wherever the focus is in the time line; each control in it is its own tab stop. -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
	class={['flex min-w-0 flex-col', className]}
	role="group"
	aria-label={label}
	data-testid="timeline"
	{onkeydown}
>
	{#if owned && src !== undefined}
		<Sound playback={standing} {src} />
	{/if}
	<div class="relative">
		<TimeStrip
			bind:this={strip}
			{duration}
			currentTime={playing.currentTime}
			bind:view
			bind:closest
			bind:whole
			base={units}
			waveform={wave}
			waveNote={waveform ? notes.wave : null}
			waveHeight={waveform ? undefined : 0}
			spectrogram={plan}
			spectrogramNote={notes.spectrogram}
			spectrogramHeight={spectrogram ? choice.height : 0}
			{choice}
			{readTile}
			bind:tilesNote
			rows={lanes.rows}
			selected={selected === null ? [] : [selected]}
			playing={!playing.paused}
			clock={() => playing.transport?.moment() ?? 0}
			ticker={playing.media instanceof HTMLVideoElement
				? presentedFrames(playing.media)
				: undefined}
			onseek={goTo}
			{onpointer}
			{grip}
			onhover={(hit, { x }) => {
				const row = hit && lanes.markAt(hit);
				hover = row === null ? null : { row, x };
			}}
			label={`${label}: the wheel scrolls it, and with Ctrl zooms`}
		>
			{#snippet overlay({ view: v, width, top })}
				{#each lanes.named as lane, n (n)}
					{#each namedRegions(lane.regions, v, width, (row) => labels.get(row) ?? '') as name (name.index)}
						<span
							class="text-foreground pointer-events-none absolute truncate px-1 text-xs leading-5"
							style:left={`${name.left}px`}
							style:width={`${name.width}px`}
							style:top={`${top(lane.rowOf(name.index)) + 2}px`}
							data-testid="mark-name">{name.label}</span
						>
					{/each}
				{/each}
				{#if pointed && hover && said}
					{@const lane = top(laneRow(pointed))}
					<!-- Above the mark's lane, over the sound and, where there is little of it, over what the app has above. -->
					<div
						class="pointer-events-none absolute left-0 z-20"
						style:width={`${width}px`}
						style:top={`${lane - CARD_ROOM}px`}
					>
						<PointerCard
							x={hover.x}
							y={CARD_ROOM}
							within={{ width, height: CARD_ROOM }}
							data-testid="mark-card"
						>
							<div class="p-2.5">{@render said(pointed)}</div>
						</PointerCard>
					</div>
				{/if}
			{/snippet}
		</TimeStrip>
	</div>
	<StripNotes waveform={wave} spectrogram={plan} {tilesNote} class="px-3" />
	{#if failed.length > 0}
		<div class="flex items-center gap-2 px-3 py-1 text-xs" role="alert">
			<span class="text-destructive">
				{failed.flatMap(({ said }) => said ?? []).join(' ') || 'Not all of it could be read.'}
			</span>
			<Button
				size="xs"
				variant="outline"
				onclick={() => {
					failed.forEach(({ again }) => again());
					strip?.focus();
				}}>Try again</Button
			>
		</div>
	{/if}
	<MediaTransport
		bind:this={bar}
		currentTime={playing.currentTime}
		bind:paused={playing.paused}
		bind:volume={playing.volume}
		bind:muted={playing.muted}
		bind:playbackRate={playing.playbackRate}
		{duration}
		{noun}
		fps={video ? units.den / units.num : null}
		onseek={goTo}
		onskip={(seconds) => {
			telling.moved();
			playing.transport?.skip(seconds);
		}}
	>
		{#snippet actions()}
			<StripZoom {strip} {closest} {whole} at={playing.currentTime} />
		{/snippet}
	</MediaTransport>
</div>
