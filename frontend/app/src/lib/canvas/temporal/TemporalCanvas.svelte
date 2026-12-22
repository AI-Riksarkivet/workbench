<script lang="ts">
	// A recording's or a video's labeling canvas: on a video its frame on top, drawn through the shared image stage so
	// zoom, pan and every image tool work on it; under it ONE time strip (`#lib/media/time/TimeStrip.svelte`) carrying
	// the waveform, the speakers, the document's segments, the regions drawn here and each track's keyframes; then the
	// shared transport. One playhead for picture and sound, as Label Studio's.
	//
	// REGIONS. Drag on the waveform or an empty region lane to make one; drag an edge to resize it, its body to move it;
	// edges snap to the playhead and to other regions' edges while snapping is on. A new region opens the class picker.
	// It calls itself ready (`data-ready`, `aria-busy`) only once a press can reach it: never while a page transition runs,
	// which hit-tests every press to the root (`#lib/view-transition.svelte.ts`).
	// Each is a `segment` row in the item's annotations, its time whole samples of the recording (`time_start`,
	// `time_end`, in the time base its dataset declares, `#lib/media/time/time-base.ts`), saved through the same door, draft and versions as a drawn shape, every
	// change on the canvas's one undo stack.
	//
	// TRACKS (video). A box drawn on a frame is a track's first keyframe; moved at another moment it gains one there, and
	// the frames between are interpolated (`./tracks.ts`). The tracks are listed at the side, one entry each; the time
	// line keeps ONE objects lane, whatever their number, so the picture keeps its height: the selected track's lifespan
	// and keyframes as diamonds (a press seeks there, a drag retimes it), or with none selected every track's keyframes
	// as ticks (a press selects that track and seeks there).
	//
	// THE PLAYHEAD'S PLACE is kept in the browser's session storage per item (`place`), so every visit to the item in the
	// tab opens where it was left, the strip's view on it. The scrubber spans the item's own stretch until the reader asks
	// for the whole recording.
	//
	// FRAMES. Every time the controller holds is a whole unit of the item's own time base, which its dataset declares and
	// the annotator names with the rows (`controller.timeBase`), so what is drawn here and what a save keeps are counted
	// in one base: a frame on a video, a sample on a recording. A dataset that declares none has its rows shown and no
	// time edited, and says so (`controller.timeUndeclared`). Seconds are spoken only here, where the element and the
	// strip speak them: the element's clock is read into the unit it falls in (`toUnit`), while a moment that is a unit's
	// start as a float holds it (a frame's own time, a time drawn at a unit and let go) is read as the unit whose start is
	// nearest (`atUnit`).
	//
	// A VIDEO'S FRAMES are the app's own (path A′, ADR 0045, `#lib/media/video`): read from the file by mediabunny,
	// decoded by WebCodecs, copied into a ring of textures on the image stage and drawn from there, playing and paused.
	// The sound and the clock are a hidden `<audio>` element playing the same file. Paused, the playhead is a frame of the
	// file's own sample table, not a time: a step goes to the frame beside it, a seek to the frame the time falls in, and a
	// keyframe lands on the unit of the item's base whose start is nearest that frame's start. A file the browser cannot
	// decode, or whose timeline the demuxer or the clock check doubts, keeps the `<video>` element's path, its frames
	// approximate, and the stage says so (`approximate`).
	// A press on the frame that begins a shape, or takes a handle of one, while the video plays stops it on the frame the
	// press was made on (`holdFrame`): the shape is saved on the frame it was drawn over, not on one playback reached
	// before the pointer was let go.
	//
	// THE LINK the element plays from lives minutes and a labeling session longer: paused, it is swapped for a fresh one
	// when it falls due, before a play or a seek asks the element to fetch again (`keepServing`); playing past it, its
	// refused read is renewed where the playhead was (`sourceRenewal`, as the dataset's player does). Both are
	// `#lib/media/media-source.ts`.
	import { flushSync, onDestroy, onMount, untrack } from 'svelte';
	import type { DiarTurns } from '@workbench/explorer-api';
	import {
		CopyPlus,
		Diamond,
		Expand,
		LogIn,
		LogOut,
		Magnet,
		Repeat,
		Rows3,
		SkipBack,
		SkipForward,
		StepBack,
		StepForward,
		ZoomIn,
		ZoomOut,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Input } from '@ui-kit/core/input';
	import { Spinner } from '@ui-kit/core/spinner';
	import { readLayer } from '#lib/api/annotations.api.ts';
	import { documentPeaks, documentSpectrogram, spectrogramTile } from '#lib/api/timeline.api.ts';
	import { perfOpen } from '#lib/gpu/perf.ts';
	import ImageStage, { type ImageStageContext } from '#lib/media/image/ImageStage.svelte';
	import type { MediaLink } from '#lib/api/media-links.svelte.ts';
	import { keepServing, sourceRenewal } from '#lib/media/media-source.ts';
	import MediaTransport from '#lib/media/time/MediaTransport.svelte';
	import TimeStrip from '#lib/media/time/TimeStrip.svelte';
	import TranscriptView from '#lib/media/time/TranscriptView.svelte';
	import {
		layout,
		partsLabel,
		type StripHit,
		type StripRow,
		type StripSpan,
		type Rgba,
	} from '#lib/media/time/strip.ts';
	import {
		clockDecimals,
		formatClock,
		formatClockRange,
		formatClockTo,
		mediaLength,
	} from '#lib/media/time/timeline.ts';
	import { cutNote } from '#lib/media/time/waveform/peaks.ts';
	import { spectrogramCutNote } from '#lib/media/time/spectrogram/spectrogram.ts';
	import { spectrogramChoice } from '#lib/media/time/spectrogram/choice.svelte.ts';
	import { soundNotes } from '#lib/media/time/sound-notes.ts';
	import { seekThrough } from '#lib/media/time/seek.ts';
	import { follow, wholeView, xOf, type TimeView } from '#lib/media/time/view.ts';
	import { rgba } from '#lib/gpu/css-color.ts';
	import { themeRgba } from '#lib/gpu/theme-colours.svelte.ts';
	import { speakerSpans } from '#lib/media/time/speakers.ts';
	import { presentedFrames } from '#lib/media/time/ticker.ts';
	import { viewTransitions } from '#lib/view-transition.svelte.ts';
	import { openFilm } from '#lib/media/video/film.ts';
	import {
		DecodedTransport,
		ElementTransport,
		type TransportHost,
		type VideoTransport,
	} from '#lib/media/video/transport.svelte.ts';
	import { AnnotationLayer, InteractionManager, type EngineContext } from '../engine/index.ts';
	import ClassPicker from '../ClassPicker.svelte';
	import CornerCount from '../CornerCount.svelte';
	import type { AnnotatorController } from '../controller.svelte.ts';
	import { labelLook, styleOf } from '../label-look.svelte.ts';
	import {
		inOrder,
		laneOf,
		neighbour,
		regionsIn,
		snapTargets,
		snapTo,
		type Region,
	} from './regions.ts';
	import { boxAt, keyframeBeside, presence } from './tracks.ts';
	import { offersKey, TIME_KEYS } from './time-keys.ts';
	import { controlTakes } from '#lib/shell/key-owner.ts';
	import { pressed as isKey } from '#lib/shell/shortcuts.svelte.ts';
	import { nearestUnit, secondsOf, unitAt, unitsIn } from '#lib/media/time/time-base.ts';
	import type { Part } from '../media.ts';

	let {
		controller,
		kind,
		mediaUrl,
		renewMedia,
		currentMedia,
		mediaDueIn,
		annotationsUrl,
		dataset,
		docId,
		parts,
		turns,
		focus,
		itemName,
		onload,
		onerror,
	}: {
		controller: AnnotatorController;
		kind: 'audio' | 'video';
		mediaUrl: string;
		/** A fresh link to the same media, or why none could be signed: asked for when the element's link stopped
		 *  serving, which a session longer than a link's life meets (`#lib/media/media-source.ts`). */
		renewMedia: () => Promise<MediaLink | null>;
		/** The link that serves now: the one held, or one signed anew shortly before it lapses. */
		currentMedia: () => Promise<MediaLink | null>;
		/** Seconds until the link `url` is due to be signed again, null when it holds. */
		mediaDueIn: (url: string) => number | null;
		annotationsUrl: string;
		dataset: string;
		docId: string;
		parts: readonly Part[];
		turns: DiarTurns;
		/** The task's own stretch of the recording, which the view opens on. */
		focus: { start: number; end: number } | null;
		itemName: string;
		onload?: () => void;
		onerror?: (message: string, status?: number) => void;
	} = $props();

	const noun = $derived(kind === 'video' ? 'video' : 'recording');

	// ── the element's own state, bound ──
	let media = $state<HTMLMediaElement | null>(null);
	let currentTime = $state(0);
	/** The element's own word on its length; `duration`, below, is the recording's. A source swapped for a fresh link
	 *  states none until it has read its metadata (`durationchange` to NaN): the last length stated stands meanwhile, so
	 *  the strip does not lose its span. */
	let elementDuration = $state(0);
	function stated(e: Event & { currentTarget: HTMLMediaElement }): void {
		const d = e.currentTarget.duration;
		if (d > 0) elementDuration = d;
	}
	let paused = $state(true);
	let volume = $state(1);
	let muted = $state(false);
	let playbackRate = $state(1);
	let mediaError = $state<string | null>(null);

	// The element keeps the link it was given while it serves: paused, a fresh one takes its place when it falls due;
	// playing past it, once it stops serving, where the playhead was. A link the holder hands down anew replaces either.
	let source = $derived(mediaUrl);
	// One keeper for the element's life: what it reads of the link (the url held, the loader's word on it) it reads in its
	// timers and events alone, so a link signed elsewhere on the page, or its own swap, does not make it again.
	$effect(() => {
		const el = media;
		if (!el) return;
		return untrack(() =>
			keepServing(el, {
				held: () => source,
				dueIn: (url) => mediaDueIn(url),
				sign: () => currentMedia(),
				// Set on the element now, so the time put back after it is the fresh source's start.
				swap: (url) => flushSync(() => (source = url)),
			}),
		);
	});
	const renewSource = sourceRenewal(
		() => renewMedia(),
		(url) => (source = url),
	);
	function onmediaerror(): void {
		const el = media;
		if (!el) return;
		void renewSource(el).then((renewed) => {
			if (!renewed) mediaError = `The ${noun} could not be played.`;
		});
	}

	// ── how it plays: a video's own decoder (path A′), or the element's path for a file it does not take, and a
	// recording's element ──
	/** What the transport asks of this canvas. */
	const host: TransportHost = {
		element: () => media,
		base: () => controller.clockBase,
		cursor: () => controller.timeCursor,
		setCursor: (unit) => controller.setTimeCursor(unit),
		clamp: (seconds) => clampT(seconds),
		declared: () => controller.timeBase !== null,
		stayPaused: () => renewSource.stayPaused(),
		placed: (seconds, stopped) => {
			keepPlace(seconds);
			// An element that has not read its media tells of no jump: the clock and what is drawn go there now.
			if (!opened) currentTime = seconds;
			strip?.reveal(seconds, stopped);
		},
	};
	/** Why a video's frames are approximate: the reason its own decoder does not draw them, in an annotator's words, the
	 *  library's or the browser's own words for it (the note's tooltip), and whether the browser has no decoder for its
	 *  picture at all (`openFilm`'s `undecodable`). */
	interface Approximate {
		reason: string;
		detail: string | null;
		undecodable: boolean;
	}
	/** Which path plays it: a video's being decided, the app's own decoder, or the element's (a recording's always). */
	type Playback =
		| { path: 'opening' }
		| { path: 'decoded'; transport: DecodedTransport }
		| { path: 'element'; transport: ElementTransport; approximate?: Approximate };
	let playback = $state.raw<Playback>(
		untrack(() => kind) === 'video'
			? { path: 'opening' }
			: { path: 'element', transport: new ElementTransport(host, 'audio') },
	);
	const transport: VideoTransport | null = $derived(
		playback.path === 'opening' ? null : playback.transport,
	);
	const elementPath = $derived(playback.path === 'element' ? playback : null);
	/** The `<video>` element the stage copies its frames from, on the element's path, once it is bound. */
	const stageVideo = $derived(elementPath && media instanceof HTMLVideoElement ? media : null);

	/** The app's decoder gave the video up after it opened (its decoder failed, a read of the file failed, its frames are
	 *  larger than this GPU's textures): the element's path takes it from the frame it was on, and says why. */
	function decoderFailed(reason: string, resumeAt: number | null): void {
		if (!alive) return;
		playback = {
			path: 'element',
			transport: new ElementTransport(host, 'video', { resumeAt }),
			approximate: { reason, detail: null, undecodable: false },
		};
	}

	onMount(() => {
		if (kind !== 'video') return;
		let gone = false;
		let made: DecodedTransport | null = null;
		void openFilm({
			serving: async () => (await currentMedia())?.url ?? null,
			renew: async () => (await renewMedia())?.url ?? null,
		}).then(async (result) => {
			if (gone) {
				if (result.ok) result.film.dispose();
				return;
			}
			if (!result.ok) {
				playback = {
					path: 'element',
					transport: new ElementTransport(host, 'video'),
					approximate: {
						reason: result.reason,
						detail: result.detail,
						undecodable: result.undecodable,
					},
				};
				return;
			}
			const t = await DecodedTransport.open(result.film, host, decoderFailed);
			if (gone) {
				t.close();
				return;
			}
			made = t;
			playback = { path: 'decoded', transport: t };
			// The first frame is the app's to draw, without waiting on the clock element: the one the playhead opens on, else
			// the film's first. The clock is put inside it again once the element has read its media (`opened`).
			t.open(place ?? untrack(() => focus)?.start ?? 0);
		});
		return () => {
			gone = true;
			made?.close();
		};
	});

	// The element was paused or played: on path A′, playing, each animation frame the smoothed clock names the frame
	// drawn; paused, the frame being heard is shown.
	$effect(() => {
		const t = transport;
		const el = media;
		const now = paused;
		if (!t || !el) return;
		return untrack(() => t.paused(now));
	});

	let view = $state<TimeView>(wholeView(0));
	/** Whether the strip shows no closer than it does now: its own word, which the zoom-in control says. */
	let closest = $state(false);
	/** The smallest step of this item's times, in seconds. */
	const unitSeconds = $derived(controller.clockBase.num / controller.clockBase.den);
	/** The strip, whose own zoom every zoom control here takes: it stops where the strip shows no closer. */
	let strip = $state<ReturnType<typeof TimeStrip> | null>(null);
	/** The bar of the recording's controls under the strip, whose sound button M presses. */
	let bar = $state<ReturnType<typeof MediaTransport> | null>(null);
	let snapping = $state(true);
	let looping = $state(false);

	// ── the waveform ──
	const peaksRead = $derived(documentPeaks({ dataset, docId }));
	const peaks = $derived(peaksRead.current);
	const waveform = $derived(peaks?.ok ? peaks.data : null);
	/** How long the recording is (`mediaLength`): what the strip spans, the view opens on and every edit is clamped to. */
	const duration = $derived(mediaLength(elementDuration, waveform));
	const cut = $derived(waveform ? cutNote(waveform, formatClock) : null);
	// ── a recording's spectrogram, under its waveform while the person shows it: its plan, then the tiles its view
	// wants ──
	const spectrogramRead = $derived(
		kind === 'audio' && spectrogramChoice.shown ? documentSpectrogram({ dataset, docId }) : null,
	);
	const spectrogramAnswer = $derived(spectrogramRead?.current);
	const spectrogram = $derived(spectrogramAnswer?.ok ? spectrogramAnswer.data : null);
	const notes = $derived(soundNotes(peaks, spectrogramRead ? spectrogramAnswer : null, noun));
	/** What the strip says of its spectrogram's tiles. */
	let tilesNote = $state<string | null>(null);
	const spectrogramCut = $derived(
		spectrogram ? spectrogramCutNote(spectrogram, formatClock) : null,
	);
	const readTile = (level: number, tile: number, signal: AbortSignal) =>
		spectrogramTile(dataset, docId, level, tile, signal);

	// ── the annotations: a recording's rows are read here; a video's with its frame, through the stage ──
	let alive = true;
	/** What this canvas attached the controller to: a canvas mounted again (the task page keys it on its task) may attach
	 *  its own before this one is destroyed, and this one must not take that away. A video's shapes are let go of by the
	 *  stage that drew them (`onstage`), before they are destroyed. */
	let attachedTable: unknown = null;
	onDestroy(() => {
		alive = false;
		if (controller.timeKeys === timeKey) controller.timeKeys = null;
		if (controller.seekTime === seekUnit) controller.seekTime = null;
		if (controller.timeGesture === holdsRegion) controller.timeGesture = null;
		if (kind === 'audio' && controller.table !== null && controller.table === attachedTable)
			controller.detachTable();
	});

	// ── the media's own time: whole units of the base its dataset declares, which the annotator names with the rows
	// (`controller.timeBase`), and seconds where the element and the strip speak them ──
	/** The unit the element's clock is in: the one whose span holds it (`currentTime`, a seek landed inside a unit). */
	const toUnit = (seconds: number): number => unitAt(seconds, controller.clockBase);
	/** The unit whose start a moment is: a presented frame's own time, or a time drawn at a unit's start and let go. */
	const atUnit = (seconds: number): number => nearestUnit(seconds, controller.clockBase);
	/** Where unit `unit` begins, in seconds, as the strip draws it. */
	const toSeconds = (unit: number): number => secondsOf(unit, controller.clockBase);

	onMount(() => {
		if (kind !== 'audio') return;
		void (async () => {
			const loaded = await readLayer(annotationsUrl);
			if (!alive) return;
			if (!loaded.ok) {
				onerror?.(loaded.detail, loaded.status);
				return;
			}
			controller.attachTable(loaded.data, annotationsUrl);
			attachedTable = controller.table;
			onload?.();
		})();
	});

	/** The task's own stretch with a little of what is around it: what the view opens on and the scrubber spans. */
	const clip = $derived.by(() => {
		if (!focus || !(duration > 0)) return null;
		const pad = Math.max(0.5, (focus.end - focus.start) * 0.25);
		return { start: Math.max(0, focus.start - pad), end: Math.min(duration, focus.end + pad) };
	});

	const placeKey = $derived(`workbench.playhead:${annotationsUrl}`);
	/** Where the playhead was last put, or has played to; null on the item's first visit in the tab, until it is put. */
	let place = keptPlace();
	// The playhead stands where it opens before the element has read its media, so a jump made meanwhile goes on from
	// there, and is where it opens then.
	currentTime = place ?? untrack(() => focus)?.start ?? 0;
	function keptPlace(): number | null {
		try {
			const kept = sessionStorage.getItem(placeKey);
			const t = kept === null ? Number.NaN : Number(kept);
			return Number.isFinite(t) && t >= 0 ? t : null;
		} catch {
			return null;
		}
	}
	function keepPlace(seconds: number): void {
		place = seconds;
		try {
			sessionStorage.setItem(placeKey, String(seconds));
		} catch {
			// A browser that keeps no session storage keeps no place between visits; nothing else depends on it.
		}
	}
	/** Where the playhead opens on a recording `length` long: where the tab left it, if it reaches that far, else at the
	 *  start of its part, or of the whole recording where it is no part of one. */
	const opensAt = (length: number): number =>
		place !== null && place <= length ? place : (focus?.start ?? 0);

	// The playhead opens for good once the element has read its media, which says how long the recording is. A place past
	// what the element states may still be in the recording: its waveform says. On path A′ the frame is the app's: one the
	// person stepped or sought to already stays.
	let opened = $state(false);
	$effect(() => {
		if (untrack(() => opened) || !(elementDuration > 0)) return;
		if (place !== null && place > duration && peaks === undefined && !peaksRead.error) return;
		opened = true;
		untrack(() => transport?.open(opensAt(duration)));
	});
	// Held still, the playhead is where it was last put (`host.placed`), whatever the element's clock reads until its seek
	// there has landed; while it plays, it is where that clock is, which `currentTime` follows a little later.
	$effect(() => {
		void currentTime;
		if (opened && !paused && media) keepPlace(media.currentTime);
	});
	// The view opens on the task's own part, with a little of what is around it, moved on to the playhead where that is
	// outside it, once the recording's length is the one it keeps: the element has read its media and the waveform's read
	// has answered, so a waveform that says the recording is longer than its element does, arriving after the element's
	// metadata, still gives the part's whole stretch.
	let viewOpened = false;
	$effect(() => {
		if (viewOpened || !(elementDuration > 0) || peaks === undefined) return;
		viewOpened = true;
		untrack(() => {
			if (clip) view = follow(clip, opensAt(duration), duration);
		});
	});

	// ── a video's frame, through the image stage, and its layer of shapes ──
	let interaction: InteractionManager | undefined;
	let labelLayer: AnnotationLayer | undefined;

	function onstage(ready: ImageStageContext): () => void {
		/** What plays the frames this stage draws: the stage is made again when that changes (`playback`). */
		const playing = transport;
		const { image, meter, picture } = ready;
		const shapes = new AnnotationLayer(image, picture, { style: styleOf(labelLook.look) });
		shapes.meter = meter;
		const opening = meter ? perfOpen(meter.name) : null;
		shapes.opening = opening;
		const im = new InteractionManager(image, picture, shapes);
		labelLayer = shapes;
		interaction = im;
		shapes.setViewport(image.getViewportBounds());
		const ctx: EngineContext = { image, shapes, interaction: im };
		im.setImageSource(null);
		// A box is kept within the picture it is drawn on.
		im.frameOf = () => ({ width: image.imageWidth, height: image.imageHeight });
		im.onGestureStart = () => playing?.holdFrame();
		/** The stage was put away: its shapes are destroyed, and a load that lands after it attaches nothing. */
		let gone = false;
		void (async () => {
			const loaded = await readLayer(
				annotationsUrl,
				undefined,
				opening
					? () => {
							opening.arrived();
							meter?.request();
						}
					: undefined,
			);
			if (!alive || gone) return;
			if (!loaded.ok) {
				onerror?.(loaded.detail, loaded.status);
				return;
			}
			shapes.load(loaded.data.table);
			shapes.sync();
			controller.attach(ctx, loaded.data, annotationsUrl);
			controller.setTrackMode(true);
			playing?.shapesLoaded(ready);
			onload?.();
		})();
		const detach = playing?.attach(ready);
		return () => {
			gone = true;
			detach?.();
			// The controller lets go of these shapes before they are destroyed: the stage is put away before this canvas's
			// own teardown runs, and a track drawn at the playhead must not be synced onto a destroyed layer. A canvas
			// mounted again in its place has attached its own, which is left alone.
			if (controller.ctx === ctx) {
				controller.detach();
				controller.setTrackMode(false);
			}
			im.destroy();
			shapes.destroy();
			interaction = undefined;
			labelLayer = undefined;
		};
	}

	$effect(() => {
		const style = styleOf(labelLook.look);
		labelLayer?.setStyle(style);
	});

	// On a recording the playhead the regions snap to is the element's.
	$effect(() => {
		if (kind === 'audio') controller.setTimeCursor(toUnit(currentTime));
	});

	// ── rows on the strip ──
	const colourCache = new Map<string, Rgba>();
	const colour = (css: string, alpha = 1): Rgba => {
		const key = `${css}/${alpha}`;
		let c = colourCache.get(key);
		if (!c) {
			c = rgba(css, alpha);
			colourCache.set(key, c);
		}
		return c;
	};

	const regions = $derived<Region[]>(
		controller.rows
			.filter((r) => r.shape === 'segment' && r.tStart !== null && r.tEnd !== null)
			.map((r) => ({
				index: r.index,
				start: toSeconds(r.tStart ?? 0),
				end: toSeconds(r.tEnd ?? 0),
			})),
	);

	/** A region being drawn, resized or moved, before it is let go. */
	let drag = $state<
		| { mode: 'create'; from: number; start: number; end: number }
		| { mode: 'start' | 'end' | 'move'; index: number; offset: number; start: number; end: number }
		| { mode: 'keyframe'; index: number; at: number }
		| null
	>(null);

	const shown = $derived.by<Region[]>(() => {
		const d = drag;
		if (!d || d.mode === 'keyframe') return regions;
		if (d.mode === 'create') return [...regions, { index: -1, start: d.start, end: d.end }];
		return regions.map((r) => (r.index === d.index ? { ...r, start: d.start, end: d.end } : r));
	});
	const lanes = $derived(laneOf(shown));
	const laneCount = $derived(Math.max(1, ...[...lanes.values()].map((l) => l + 1)));
	const labels = $derived(new Map(controller.rows.map((r) => [r.index, r.label])));
	const labelOf = (index: number): string => labels.get(index) ?? '';

	/** The least width a region's class is written on it: narrower, the strip's own block or the region alone says
	 *  it is there, and the list at the side names it. */
	const LABEL_PX = 12;
	/** The regions as they are saved, in order of start: found again when a region changes, never for a view. */
	const ordered = $derived(inOrder(regions));
	/** The regions in `v` wide enough to carry their class, each where it is on a strip `width` pixels wide: found by a
	 *  binary search over `ordered`, with the one being dragged where the drag has it. */
	function labelled(
		v: TimeView,
		width: number,
	): { index: number; label: string; left: number; width: number }[] {
		const out: { index: number; label: string; left: number; width: number }[] = [];
		const d = drag && drag.mode !== 'keyframe' && drag.mode !== 'create' ? drag : null;
		const inView = regionsIn(ordered, v.start, v.end).filter((r) => r.index !== d?.index);
		if (d) inView.push({ index: d.index, start: d.start, end: d.end });
		for (const r of inView) {
			if (r.end <= v.start || r.start >= v.end) continue;
			const left = Math.max(0, xOf(v, r.start, width));
			const wide = xOf(v, Math.min(r.end, v.end), width) - left;
			if (wide < LABEL_PX) continue;
			const label = labelOf(r.index);
			if (label) out.push({ index: r.index, label, left, width: wide });
		}
		return out;
	}

	/** Picks the strip draws selected whatever row is selected (`StripSpan.pick`): the selected track's lifespan, and
	 *  the document's parts the task is on. Past any row's index. */
	const PICK_PRESENCE = 0xffff_fffe;
	const PICK_OWN = 0xffff_fffd;
	const stripSelected = $derived(
		controller.selectedIndex !== null && controller.selectedIndex >= 0
			? [controller.selectedIndex, PICK_PRESENCE, PICK_OWN]
			: [PICK_PRESENCE, PICK_OWN],
	);

	/** The objects lane: the selected track's lifespan and keyframes, or with none selected every track's keyframes as
	 *  ticks. One lane at any count of tracks, so the time line does not grow as objects are added. */
	function objectsLane(): StripRow {
		const track = controller.selectedTrack;
		if (track) {
			const c = colour(controller.classColour.get(track.label) ?? '#64748b');
			return {
				id: 'objects',
				label: controller.trackName(track.group),
				height: 22,
				edges: true,
				spans: presence(track, toUnit(duration)).map((p, i) => ({
					key: `${track.group}:${i}`,
					start: p.start,
					end: p.end,
					colour: c,
					pick: PICK_PRESENCE,
				})),
				markers: track.keyframes.map((k) => ({
					key: k.id,
					t: drag?.mode === 'keyframe' && drag.index === k.index ? atUnit(drag.at) : k.t,
					colour: k.outside ? colour('#64748b') : c,
					pick: k.index,
				})),
			};
		}
		return {
			id: 'objects',
			label: controller.tracks.length > 0 ? 'Keyframes' : 'Objects',
			height: 22,
			spans: [],
			markers: controller.tracks.flatMap((t) => {
				const c = colour(controller.classColour.get(t.label) ?? '#64748b');
				return t.keyframes.map((k) => ({
					key: k.id,
					t: k.t,
					colour: k.outside ? colour('#64748b') : c,
					tick: true,
				}));
			}),
		};
	}

	const stripRows = $derived.by<StripRow[]>(() => {
		const out: StripRow[] = [];
		// Who speaks when, on one lane however many speak, as the player draws them (`speakers.ts`).
		if (turns.length > 0)
			out.push({
				id: 'speakers',
				label: 'Speakers',
				height: 16,
				turns: true,
				noun: ['turn', 'turns'],
				spans: speakerSpans(turns, (token) => themeRgba(token, '#888888'), controller.clockBase),
			});
		if (parts.length > 0)
			out.push({
				id: 'parts',
				label: partsLabel(parts),
				height: 22,
				noun: ['segment', 'segments'],
				spans: parts.map((p, i) => ({
					key: `part:${i}`,
					start: atUnit(p.start),
					end: atUnit(p.end),
					pick: p.own ? PICK_OWN : undefined,
				})),
			});
		if (kind === 'video') out.push(objectsLane());
		for (let lane = 0; lane < laneCount; lane += 1)
			out.push({
				id: `regions:${lane}`,
				label: lane === 0 ? 'Regions' : '',
				height: 24,
				edges: true,
				noun: ['region', 'regions'],
				spans: shown
					.filter((r) => lanes.get(r.index) === lane)
					.map((r): StripSpan => {
						const label = r.index >= 0 ? labelOf(r.index) : '';
						return {
							key: `region:${r.index}`,
							start: atUnit(r.start),
							end: atUnit(r.end),
							colour: colour(controller.classColour.get(label) ?? '#64748b'),
							label,
							pick: r.index >= 0 ? r.index : undefined,
							hollow: !label,
						};
					}),
			});
		// The compared version's regions where they differ from the item's own: one only it has, or one placed or
		// classed otherwise, on lanes of their own under the item's.
		const compared = controller.compareDiff.filter(
			(e) => e.kind !== 'same' && e.theirs?.time && e.theirs.shape === 'segment',
		);
		if (compared.length > 0) {
			const spans = compared.map((e) => ({
				index: e.theirs?.index ?? 0,
				start: e.theirs?.time?.start ?? 0,
				end: e.theirs?.time?.end ?? 0,
			}));
			const comparedLanes = laneOf(spans);
			const count = Math.max(1, ...[...comparedLanes.values()].map((l) => l + 1));
			for (let lane = 0; lane < count; lane += 1)
				out.push({
					id: `compared:${lane}`,
					label: lane === 0 ? (controller.compare?.name ?? 'Compared') : '',
					height: 20,
					edges: true,
					noun: ['region', 'regions'],
					spans: compared
						.filter((e) => comparedLanes.get(e.theirs?.index ?? 0) === lane)
						.map((e) => ({
							key: `compared:${e.theirs?.index}`,
							start: atUnit(e.theirs?.time?.start ?? 0),
							end: atUnit(e.theirs?.time?.end ?? 0),
							colour: colour(e.kind === 'theirs' ? '#f59e0b' : '#db2777'),
							label: e.theirs?.label ?? '',
							hollow: true,
						})),
				});
		}
		return out;
	});

	// ── pointer on the strip ──
	/** Pixels on the strip's time axis as seconds at the view as it is: the axis is the strip less its names' gutter. */
	const pxToSeconds = (px: number): number => {
		const axis =
			stripBox?.querySelector<HTMLElement>('[data-testid="time-strip"]')?.clientWidth ?? 0;
		return (px / Math.max(1, axis)) * (view.end - view.start);
	};
	const snap = (t: number, moving: number | null): number =>
		snapping ? snapTo(t, snapTargets(regions, moving, currentTime), pxToSeconds(8)) : t;
	const clampT = (t: number): number => Math.max(0, duration > 0 ? Math.min(t, duration) : t);

	function onpointer(kindOf: 'down' | 'move' | 'up', hit: StripHit, e: PointerEvent): boolean {
		if (kindOf === 'down') {
			const t = clampT(hit.t);
			if (hit.area === 'row' && hit.marker) {
				const index = Number(controller.rows.find((r) => r.id === hit.marker?.key)?.index);
				if (Number.isFinite(index)) {
					// A tick picks its track; a keyframe of the selected track is taken to drag it in time.
					const ticked = hit.marker.tick === true;
					controller.select(index);
					seekUnit(hit.marker.t);
					if (!ticked && controller.canEditTime)
						drag = { mode: 'keyframe', index, at: toSeconds(hit.marker.t) };
				}
				return true;
			}
			if (hit.area === 'row' && hit.row === 'objects') {
				seek(t);
				return true;
			}
			if (hit.area === 'row' && hit.row.startsWith('regions:') && hit.span) {
				const index = Number(hit.span.key.slice('region:'.length));
				controller.select(index);
				if (!controller.canEditTime) return true;
				const r = regions.find((x) => x.index === index);
				if (!r) return true;
				drag = {
					mode: hit.edge ?? 'move',
					index,
					offset: t - r.start,
					start: r.start,
					end: r.end,
				};
				return true;
			}
			const onRegionLane = hit.area === 'row' && hit.row.startsWith('regions:');
			if ((hit.area === 'wave' || onRegionLane) && controller.canMarkTime && !e.shiftKey) {
				const from = snap(t, null);
				drag = { mode: 'create', from, start: from, end: from };
				return true;
			}
			return false;
		}
		const d = drag;
		if (!d) return false;
		const t = clampT(hit.t);
		if (kindOf === 'move') {
			if (d.mode === 'create') {
				const at = snap(t, null);
				drag = { ...d, start: Math.min(d.from, at), end: Math.max(d.from, at) };
			} else if (d.mode === 'start')
				drag = { ...d, start: Math.min(snap(t, d.index), d.end - unitSeconds) };
			else if (d.mode === 'end')
				drag = { ...d, end: Math.max(snap(t, d.index), d.start + unitSeconds) };
			else if (d.mode === 'move') {
				const length = d.end - d.start;
				let start = clampT(t - d.offset);
				const snapped = snap(start, d.index);
				const snappedEnd = snap(start + length, d.index);
				if (snapped !== start) start = snapped;
				else if (snappedEnd !== start + length) start = snappedEnd - length;
				start = Math.min(Math.max(0, start), Math.max(0, duration - length));
				drag = { ...d, start, end: start + length };
			} else if (d.mode === 'keyframe') drag = { ...d, at: t };
			return true;
		}
		drag = null;
		if (d.mode === 'create') {
			// A press with no drag is a click: it seeks rather than making a region nobody can see.
			if (d.end - d.start < pxToSeconds(4)) seek(d.from);
			else controller.addSegment(atUnit(d.start), atUnit(d.end));
		} else if (d.mode === 'keyframe') controller.retimeKeyframe(d.index, atUnit(d.at));
		else controller.updateSegmentTime(d.index, atUnit(d.start), atUnit(d.end));
		return true;
	}

	// ── playback ──
	function seek(t: number): void {
		transport?.seek(clampT(t));
	}

	/** `seconds` on from where the playhead is, or is on its way to, or back. */
	const skip = (seconds: number): void => transport?.skip(seconds);

	/** Where `[` and `]` mark at the element's time `t`: on path A′ the unit of the frame being reached or shown, else the
	 *  unit `t` is in. */
	const markUnit = (t: number): number => transport?.markUnit(t) ?? toUnit(t);

	/** Go to unit `unit` of the playhead's base. */
	function seekUnit(unit: number): void {
		transport?.seekUnit(unit);
	}

	const selectedRegion = $derived(
		regions.find((r) => r.index === controller.selectedIndex) ?? null,
	);

	function playRegion(): void {
		const r = selectedRegion;
		if (!r) return;
		seek(r.start);
		transport?.play();
	}

	// While a region plays, it stops at its end, or starts again with looping on.
	$effect(() => {
		const r = selectedRegion;
		if (paused || !r || !media) return;
		const el = media;
		let frame = 0;
		const watch = () => {
			if (el.currentTime >= r.end) {
				if (looping) seekThrough(el, r.start);
				else if (el.currentTime - r.end < 0.25) el.pause();
			}
			frame = requestAnimationFrame(watch);
		};
		frame = requestAnimationFrame(watch);
		return () => cancelAnimationFrame(frame);
	});

	/** Step `n` frames from the one the playhead is on. */
	function stepFrames(n: number): void {
		transport?.step(n);
	}

	/** Move the selected region's `edge` by `delta` units, keeping it at least one unit long and on the media. */
	function nudge(edge: 'start' | 'end', delta: number): void {
		const r = selectedRow;
		if (!r || r.tStart === null || r.tEnd === null) return;
		const last = Math.max(r.tEnd, toUnit(duration));
		const start = edge === 'start' ? Math.max(0, Math.min(r.tStart + delta, r.tEnd - 1)) : r.tStart;
		const end = edge === 'end' ? Math.min(last, Math.max(r.tEnd + delta, r.tStart + 1)) : r.tEnd;
		controller.updateSegmentTime(r.index, start, end);
	}

	/** `seconds` of the keyboard's nudge as whole units of the item: a frame's own step is one. */
	const unitsOf = (seconds: number): number => unitsIn(seconds, controller.clockBase);

	/** Where a region being marked from the keyboard starts (`[`), until its end is (`]`), it is let go of, or another
	 *  annotation is chosen. */
	let markedStart = $derived.by<number | null>(() => {
		void controller.selectedIndex;
		return null;
	});

	/** Whether a region is held under the pointer: the controller's autosave waits for its release. */
	const holdsRegion = (): boolean => drag !== null;

	const TIME_IDS = Object.keys(TIME_KEYS) as (keyof typeof TIME_KEYS)[];

	/** The time keys (`time-keys.ts`), from the strip or, through the page's handler, from anywhere on the item (the
	 *  frame a box was just drawn on included). True when the key was one of them. */
	function timeKey(e: KeyboardEvent): boolean {
		// An open class picker takes the keys (the page's handler hands them to it).
		if (controller.picker || e.ctrlKey || e.metaKey || controlTakes(e)) return false;
		const t = media?.currentTime ?? 0;
		const step = kind === 'video' ? 1 : unitsOf(0.01);
		const handled = (): void => {
			e.preventDefault();
			e.stopPropagation();
		};
		const id = TIME_IDS.find((one) => isKey(e, TIME_KEYS[one]));
		if (id === undefined) return false;
		const item = { kind, regions: controller.regionKeys, edits: controller.canEditTime };
		if (!offersKey(TIME_KEYS[id], item)) {
			// 10 ms are no step on a video, but the browser's own Alt+← would leave the page.
			if (id === 'fine') handled();
			return id === 'fine';
		}
		switch (id) {
			case 'playRegion':
				handled();
				playRegion();
				return true;
			case 'play':
				handled();
				if (media?.paused) transport?.play();
				else media?.pause();
				return true;
			case 'second':
			case 'fine':
			case 'step': {
				handled();
				const sign = e.key === 'ArrowLeft' ? -1 : 1;
				if (kind === 'video' && !e.shiftKey) stepFrames(sign);
				else skip(sign * (e.shiftKey ? 1 : e.altKey ? 0.01 : 0.1));
				return true;
			}
			// The element's clock, which a seek sets at once: the playhead a key just moved is where [ and ] mark, before
			// the cursor that follows the element has caught up. On path A′ the frame being reached or shown: its unit.
			case 'start':
				handled();
				if (selectedRow?.tStart != null) nudge('start', markUnit(t) - selectedRow.tStart);
				else if (controller.canMarkTime) markedStart = markUnit(t);
				return true;
			case 'end':
				handled();
				if (selectedRow?.tEnd != null) nudge('end', markUnit(t) - selectedRow.tEnd);
				else if (markedStart !== null) {
					const at = markUnit(t);
					controller.addSegment(Math.min(markedStart, at), Math.max(markedStart, at));
					markedStart = null;
				}
				return true;
			case 'letGo':
				if (markedStart === null) return false;
				handled();
				markedStart = null;
				return true;
			case 'nudgeStart':
				handled();
				nudge('start', (e.key === ',' ? -1 : 1) * (e.altKey ? unitsOf(0.1) : step));
				return true;
			case 'nudgeEnd':
				handled();
				nudge('end', (e.key === '<' ? -1 : 1) * (e.altKey ? unitsOf(0.1) : step));
				return true;
			case 'next':
			case 'previous': {
				handled();
				const next = neighbour(
					regions,
					controller.selectedIndex,
					isKey(e, TIME_KEYS.next) ? 1 : -1,
				);
				if (next) controller.pick(next.index);
				return true;
			}
			case 'loop':
				handled();
				looping = !looping;
				return true;
			case 'snap':
				handled();
				snapping = !snapping;
				return true;
			case 'mute':
				handled();
				bar?.toggleMute();
				return true;
			case 'outside':
				handled();
				controller.toggleOutside();
				return true;
			case 'copy':
				handled();
				controller.copyToNextFrame();
				stepFrames(1);
				return true;
			case 'zoomIn':
				handled();
				strip?.zoomBy(1.5, t);
				return true;
			case 'zoomOut':
				handled();
				strip?.zoomBy(1 / 1.5, t);
				return true;
			case 'whole':
				handled();
				strip?.showWhole();
				return true;
		}
	}

	function onkeydown(e: KeyboardEvent): void {
		timeKey(e);
	}

	/** The canvas's description to a screen reader: the keys an item with time has of its own. The sheet lists them all. */
	const keysSaid = $derived(
		[
			`Space plays and M mutes. The arrows move the playhead ${kind === 'video' ? 'a frame' : '100 ms'}, with Shift a second.`,
			...(controller.canMarkTime
				? [
						'Drag on the waveform to make a region; [ and ] set its start and end at the playhead, and S snaps its edges.',
					]
				: []),
			...(controller.regionKeys === 'none'
				? []
				: [
						'Shift+Space plays the selected region and L loops it; N and P go to the next and the previous.',
					]),
			...(kind === 'video' && controller.canEditTime
				? ['T copies the selected track to the next frame; O marks it outside the picture.']
				: []),
		].join(' '),
	);

	/** What a reader who takes no edit sees counted: the tracks on a video and the regions, each said once. */
	const countLine = $derived.by(() => {
		const said = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
		const tracks = controller.tracks.length;
		if (kind !== 'video') return said(regions.length, 'region');
		if (regions.length === 0) return said(tracks, 'track');
		return `${said(tracks, 'track')} · ${said(regions.length, 'region')}`;
	});

	// ── what the selected region says ──
	const selectedRow = $derived(
		selectedRegion ? (controller.rows.find((r) => r.index === selectedRegion.index) ?? null) : null,
	);

	/** Start from the document's own segments: each becomes an unlabelled region carrying its text, to correct. They are
	 *  the dataset's, not a model's, so none is a proposal: the person classes each before the item is submitted. */
	function importParts(): void {
		for (const p of parts)
			controller.addSegment(atUnit(p.start), atUnit(p.end), {
				text: p.text,
				label: '',
				status: 'accepted',
				source: 'dataset',
			});
	}

	// The class picker of a region opens over it on the strip.
	let stripBox = $state<HTMLDivElement | null>(null);
	/** A recording has nothing else to look at, so its waveform takes the height; under a video it is a lane. */
	const waveHeight = $derived(kind === 'audio' ? 144 : 40);
	/** A recording's spectrogram lies under its waveform; a video has none. */
	const spectrogramHeight = $derived(kind === 'audio' ? spectrogramChoice.height : 0);
	const rowTops = $derived(
		new Map(layout(stripRows, waveHeight + spectrogramHeight).map(({ top, row }) => [row.id, top])),
	);
	const pickerAnchor = $derived.by(() => {
		const open = controller.picker;
		if (!open || !stripBox || !regionEl) return null;
		const r = regions.find((x) => x.index === open.index);
		if (!r) return null;
		const strip = stripBox.querySelector('[data-testid="time-strip"]');
		if (!(strip instanceof HTMLElement)) return null;
		const at = strip.getBoundingClientRect();
		const origin = regionEl.getBoundingClientRect();
		const top = rowTops.get(`regions:${lanes.get(r.index) ?? 0}`) ?? 0;
		const x0 = xOf(view, r.start, strip.clientWidth);
		const x1 = xOf(view, r.end, strip.clientWidth);
		return {
			x: at.left - origin.left + x0,
			y: at.top - origin.top + top,
			width: Math.max(4, x1 - x0),
			height: 24,
		};
	});
	/** Where the lanes do not all fit the time line's share of the canvas, a wheel turned down over them scrolls them, not
	 *  time: it is kept from the strip, and the browser scrolls their box. */
	function lanesTakeWheel(e: WheelEvent & { currentTarget: HTMLElement }): void {
		const box = e.currentTarget;
		if (e.ctrlKey || e.metaKey || e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
		if (box.scrollHeight <= box.clientHeight) return;
		const top = box.querySelector('[data-testid="time-strip"]')?.getBoundingClientRect().top ?? 0;
		if (e.clientY - top >= Math.min(...rowTops.values())) e.stopPropagation();
	}
	let regionEl = $state<HTMLDivElement | null>(null);
	const refocus = (): void => regionEl?.focus();

	onMount(() => {
		regionEl?.focus();
		controller.timeKeys = timeKey;
		controller.timeGesture = holdsRegion;
		controller.seekTime = seekUnit;
	});
</script>

<!-- The transport's frame and keyframe controls on a video: each a button for a key of the time canvas. -->
{#snippet trackControls()}
	{@const track = controller.selectedTrack}
	{@const editable =
		track !== null && controller.canEditTime && !controller.lockedTracks.has(track.group)}
	{@const out = track !== null && boxAt(track, controller.timeCursor) === null}
	<span class="bg-border mx-1 h-4 w-px" aria-hidden="true"></span>
	<Button
		variant="ghost"
		size="icon-xs"
		aria-label="Previous frame"
		title="Previous frame (←)"
		onclick={() => stepFrames(-1)}><StepBack class="size-3.5" /></Button
	>
	<Button
		variant="ghost"
		size="icon-xs"
		aria-label="Next frame"
		title="Next frame (→)"
		onclick={() => stepFrames(1)}><StepForward class="size-3.5" /></Button
	>
	<Button
		variant="ghost"
		size="icon-xs"
		aria-label="Previous keyframe"
		title={track
			? `Previous keyframe of ${controller.trackName(track.group)}`
			: 'Previous keyframe: select a track first'}
		disabled={!track || keyframeBeside(track, controller.timeCursor, -1) === null}
		onclick={() => controller.stepKeyframe(-1)}><SkipBack class="size-3.5" /></Button
	>
	<Button
		variant="ghost"
		size="icon-xs"
		aria-label="Next keyframe"
		title={track
			? `Next keyframe of ${controller.trackName(track.group)}`
			: 'Next keyframe: select a track first'}
		disabled={!track || keyframeBeside(track, controller.timeCursor, 1) === null}
		onclick={() => controller.stepKeyframe(1)}><SkipForward class="size-3.5" /></Button
	>
	<Button
		variant="ghost"
		size="icon-xs"
		aria-label="Keyframe here"
		title={controller.heldHint ?? "Pin the selected track's box at this frame, as a keyframe"}
		disabled={!editable}
		onclick={() => controller.keyframeHere()}><Diamond class="size-3.5" /></Button
	>
	<Button
		variant="ghost"
		size="icon-xs"
		aria-label="Copy to the next frame"
		title={controller.heldHint ??
			"Copy the selected track's box to the next frame, as a keyframe (T)"}
		disabled={!editable || out}
		onclick={() => {
			controller.copyToNextFrame();
			stepFrames(1);
		}}><CopyPlus class="size-3.5" /></Button
	>
	<Button
		variant={out ? 'secondary' : 'ghost'}
		size="icon-xs"
		aria-label={out ? 'Back in the picture here' : 'Outside the picture here'}
		aria-pressed={out}
		title={controller.heldHint ??
			(out
				? 'The selected track is outside the picture here: bring it back in (O)'
				: 'The selected track leaves the picture here (O)')}
		disabled={!editable}
		onclick={() => controller.toggleOutside()}
		>{#if out}<LogIn class="size-3.5" />{:else}<LogOut class="size-3.5" />{/if}</Button
	>
{/snippet}

<!-- The temporal canvas: one focusable region whose keys play, step and edit regions; the strip and the transport are
     its controls. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
	bind:this={regionEl}
	class="focus-visible:ring-ring relative flex h-full min-h-0 w-full flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset"
	role="application"
	aria-label={`Labeling canvas: ${itemName}`}
	aria-roledescription={kind === 'video' ? 'video labeling canvas' : 'recording labeling canvas'}
	aria-describedby="temporal-keys"
	tabindex="0"
	data-testid="temporal-canvas"
	data-kind={kind}
	data-ready={controller.table !== null && opened && !viewTransitions.running ? 'true' : 'false'}
	aria-busy={controller.table === null || !opened || viewTransitions.running}
	data-path={kind === 'video' ? playback.path : null}
	{onkeydown}
>
	<p id="temporal-keys" class="sr-only">{keysSaid}</p>
	{#if kind === 'video'}
		<!-- The frame, drawn by the shared image stage: from the app's own decoder (path A′), the hidden `<audio>` element
		     its sound and clock; or, for a file that decoder does not take, from the hidden `<video>` element. -->
		<div
			class="bg-muted/40 relative min-h-40 flex-1"
			data-testid="video-frame"
			data-path={playback.path}
		>
			{#if playback.path === 'decoded'}
				<audio
					bind:this={media}
					bind:currentTime
					ondurationchange={stated}
					bind:paused
					bind:volume
					bind:muted
					bind:playbackRate
					src={source}
					preload="auto"
					class="hidden"
					data-testid="film-clock"
					onseeking={() => transport?.seeking()}
					onerror={onmediaerror}
				></audio>
			{:else if elementPath}
				<video
					bind:this={media}
					bind:currentTime
					ondurationchange={stated}
					bind:paused
					bind:volume
					bind:muted
					bind:playbackRate
					src={source}
					crossorigin="anonymous"
					playsinline
					preload="auto"
					class="hidden"
					onseeking={() => transport?.seeking()}
					onseeked={() => elementPath?.transport.seeked()}
					onloadedmetadata={(e) => elementPath?.transport.metadata(e.currentTarget)}
					onerror={onmediaerror}
				>
					<track kind="captions" />
				</video>
			{/if}
			{#if playback.path === 'decoded' || stageVideo}
				<!-- Made again when what plays its frames changes: the decoder's, then the element's once it gave up. -->
				{#key transport}
					<ImageStage
						video={stageVideo}
						frames={playback.path === 'decoded'}
						label={itemName}
						controls
						fitPadding={8}
						perfName="labeling canvas (video)"
						perfRebuilds
						canPan={() => interaction?.currentTool === 'pan'}
						onready={onstage}
						onerror={(failure) => {
							// No device is the stage's own to say, beside its Try again: the item did not fail to load.
							if (failure.kind === 'load') onerror?.(failure.message);
						}}
						onviewport={(bounds) => {
							labelLayer?.setViewport(bounds);
							interaction?.updateHandles();
						}}
					/>
				{/key}
			{/if}
			{#if playback.path === 'decoded' && playback.transport.waiting}
				<Spinner
					showLabel
					size="sm"
					label="Decoding the frame…"
					class="bg-card/85 absolute top-2 left-2 z-20 gap-1 rounded-sm px-2 py-1 text-xs"
					data-testid="frame-waiting"
				/>
			{:else if elementPath?.transport.noPicture}
				<p
					class="bg-card/85 text-muted-foreground absolute top-2 left-2 z-20 max-w-[80%] rounded-sm px-2 py-1 text-xs"
					role="status"
					data-testid="no-picture"
					title={elementPath.approximate?.detail}
				>
					This {noun}’s picture cannot be shown in this browser{elementPath.approximate?.undecodable
						? `: ${elementPath.approximate.reason}`
						: ''}. Its sound plays.
				</p>
			{:else if elementPath?.approximate}
				<p
					class="bg-card/85 text-muted-foreground absolute top-2 left-2 z-20 max-w-[80%] rounded-sm px-2 py-1 text-xs"
					role="status"
					data-testid="frames-approximate"
					title={elementPath.approximate.detail}
				>
					Frames are approximate for this {noun}: {elementPath.approximate.reason}.
				</p>
			{/if}
			{#if controller.hiddenShapes.size > 0}
				<CornerCount text="{controller.hiddenShapes.size} hidden" data-testid="hidden-count" />
			{/if}
		</div>
	{:else}
		<audio
			bind:this={media}
			bind:currentTime
			ondurationchange={stated}
			bind:paused
			bind:volume
			bind:muted
			bind:playbackRate
			src={source}
			preload="auto"
			class="hidden"
			onseeking={() => transport?.seeking()}
			onseeked={() => elementPath?.transport.seeked()}
			onerror={onmediaerror}
		></audio>
	{/if}

	<div
		class={[
			'flex min-h-0 flex-col',
			kind === 'video' ? 'border-border max-h-[45%] shrink border-t' : 'shrink-0 pt-12',
		]}
		bind:this={stripBox}
		data-testid="temporal-timeline"
	>
		<div class="flex shrink-0 items-center gap-1 px-2 py-1 text-xs">
			<span class="text-muted-foreground min-w-0 flex-1 truncate" data-testid="temporal-status">
				{#if markedStart !== null && controller.canMarkTime}Region from {formatClockTo(
					toSeconds(markedStart),
					clockDecimals(0, unitSeconds),
				)}: press ] at its end, or Esc to let it go.
				{:else if selectedRegion}Region {formatClockRange(
						selectedRegion.start,
						selectedRegion.end,
						unitSeconds,
						1,
					)}{selectedRow?.label ? ` · ${selectedRow.label}` : ''}
				{:else if controller.canEditTime && kind === 'video'}{controller.canMarkTime
						? 'Draw a box on the frame, or drag on the waveform to mark a region.'
						: 'Draw a box on the frame: it follows its object through the keyframes you set.'}
				{:else if controller.canMarkTime}Drag on the waveform to mark a region.
				{:else if controller.canEditTime}None of this project's classes marks a region of time.
				{:else if controller.table !== null}{countLine}{/if}
			</span>
			{#if controller.canMarkTime && regions.length === 0 && parts.length > 0}
				<Button variant="secondary" size="xs" onclick={importParts} data-testid="import-parts">
					<Rows3 class="size-3.5" /> Start from the {parts.length}
					{kind === 'video' ? 'shots' : 'segments'}
				</Button>
			{/if}
			{#if controller.regionKeys === 'edit'}
				<Button
					variant={snapping ? 'secondary' : 'ghost'}
					size="xs"
					aria-pressed={snapping}
					title="Snap edges to the playhead and to other regions (S)"
					onclick={() => (snapping = !snapping)}
				>
					<Magnet class="size-3.5" /> Snap
				</Button>
			{/if}
			{#if controller.regionKeys !== 'none'}
				<Button
					variant={looping ? 'secondary' : 'ghost'}
					size="xs"
					aria-pressed={looping}
					title="Loop the selected region while it plays (L)"
					onclick={() => (looping = !looping)}
				>
					<Repeat class="size-3.5" /> Loop
				</Button>
			{/if}
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label={closest
					? 'Zoom in on the time line: this is the closest zoom'
					: 'Zoom in on the time line'}
				title={closest ? 'This is the closest zoom' : 'Zoom in (+, or Ctrl with the wheel)'}
				aria-disabled={closest}
				class={closest ? 'opacity-50' : ''}
				data-testid="temporal-zoom-in"
				onclick={() => strip?.zoomBy(1.5, currentTime)}><ZoomIn class="size-3.5" /></Button
			>
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Zoom out on the time line"
				title="Zoom out (−)"
				onclick={() => strip?.zoomBy(1 / 1.5, currentTime)}><ZoomOut class="size-3.5" /></Button
			>
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Show the whole time line"
				title="The whole recording (0)"
				onclick={() => strip?.showWhole()}><Expand class="size-3.5" /></Button
			>
		</div>
		<!-- The lanes scroll inside the time line's share of the canvas, so the picture keeps its place. -->
		<div class="min-h-0 shrink overflow-y-auto px-2" onwheelcapture={lanesTakeWheel}>
			<TimeStrip
				bind:this={strip}
				{duration}
				{currentTime}
				bind:view
				bind:closest
				base={controller.clockBase}
				selected={stripSelected}
				{waveform}
				waveNote={notes.wave}
				rows={stripRows}
				{waveHeight}
				{spectrogram}
				spectrogramNote={notes.spectrogram}
				{spectrogramHeight}
				{readTile}
				bind:tilesNote
				playing={!paused}
				clock={() => transport?.moment() ?? 0}
				ticker={kind === 'video' && media instanceof HTMLVideoElement
					? presentedFrames(media)
					: undefined}
				onseek={seek}
				{onpointer}
				label={`Time line of the ${noun}`}
			>
				{#snippet overlay({ view: v, width, top })}
					{#each labelled(v, width) as r (r.index)}
						<span
							class="text-foreground pointer-events-none absolute truncate px-1 text-xs leading-5"
							style:left={`${r.left}px`}
							style:width={`${r.width}px`}
							style:top={`${top(`regions:${lanes.get(r.index) ?? 0}`) + 2}px`}
							data-testid="region-label">{r.label}</span
						>
					{/each}
				{/snippet}
			</TimeStrip>
		</div>
		{#if cut}
			<p class="text-muted-foreground px-3 text-xs" data-testid="wave-cut">{cut}</p>
		{/if}
		{#if spectrogramCut}
			<p class="text-muted-foreground px-3 text-xs" data-testid="spectrogram-cut">
				{spectrogramCut}
			</p>
		{/if}
		{#if tilesNote}
			<p class="text-muted-foreground px-3 text-xs" data-testid="spectrogram-tiles-note">
				{tilesNote}
			</p>
		{/if}
		{#if selectedRow && controller.offersTranscription(selectedRow.label) && controller.classDefs.length > 0}
			<label class="flex items-center gap-2 px-3 py-1 text-xs" data-testid="region-transcription">
				<span class="text-muted-foreground shrink-0">Transcription</span>
				<Input
					size="sm"
					disabled={!controller.editing}
					value={selectedRow.text}
					placeholder="What is said in this region"
					oninput={(e) => controller.updateField(selectedRow.index, 'text', e.currentTarget.value)}
				/>
			</label>
		{/if}
		{#if controller.timeUndeclared}
			<p class="text-muted-foreground px-3 text-xs" data-testid="time-undeclared">
				{controller.timeUndeclared}
			</p>
		{/if}
		{#if mediaError}
			<p class="text-destructive px-3 text-xs" role="alert">{mediaError}</p>
		{/if}
		<MediaTransport
			bind:this={bar}
			{currentTime}
			bind:paused
			bind:volume
			bind:muted
			bind:playbackRate
			{duration}
			{noun}
			{clip}
			onseek={seek}
			onskip={skip}
			fps={kind === 'video' && controller.timeBase !== null
				? controller.timeBase.den / controller.timeBase.num
				: null}
			class="border-border shrink-0 border-t"
		>
			{#snippet actions()}
				{#if kind === 'video'}
					{@render trackControls()}
				{/if}
			{/snippet}
		</MediaTransport>
	</div>
	{#if kind === 'audio'}
		<!-- What the recording says, part by part: a line seeks there, the item's own part is marked. -->
		<TranscriptView
			lines={parts.map((p, i) => ({ key: `part:${i}`, start: p.start, end: p.end, text: p.text }))}
			{currentTime}
			onseek={seek}
			class="border-border min-h-0 flex-1 border-t"
			empty="The dataset holds no transcript for this recording."
		/>
	{/if}
	{#if pickerAnchor}
		<ClassPicker {controller} anchor={pickerAnchor} onclose={refocus} />
	{/if}
</div>
