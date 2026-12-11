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
	// THE PLAYHEAD outlives a reload: it is kept in the browser's session storage per item (`playheadKey`), and the
	// scrubber spans the item's own stretch until the reader asks for the whole recording.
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
	// THE LINK the element plays from lives minutes and a labeling session longer: when it stops serving, a fresh one is
	// signed and takes its place where the playhead was (`#lib/media/media-source.ts`, as the dataset's player does).
	import { onDestroy, onMount, untrack } from 'svelte';
	import { on } from 'svelte/events';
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
		LoaderCircle,
		ZoomIn,
		ZoomOut,
	} from '@lucide/svelte';
	import { Button } from '@riksarkivet/ui/button';
	import { Input } from '@riksarkivet/ui/input';
	import { readLayer } from '#lib/api/annotations.api.ts';
	import { documentPeaks } from '#lib/api/timeline.api.ts';
	import { perfOpen } from '#lib/gpu/perf.ts';
	import ImageStage, { type ImageStageContext } from '#lib/media/image/ImageStage.svelte';
	import type { MediaLink } from '#lib/api/media-links.svelte.ts';
	import { sourceRenewal } from '#lib/media/media-source.ts';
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
	import { seekThrough } from '#lib/media/time/seek.ts';
	import { wholeView, xOf, type TimeView } from '#lib/media/time/view.ts';
	import { rgba } from '#lib/gpu/css-color.ts';
	import { themeRgba } from '#lib/gpu/theme-colours.svelte.ts';
	import { speakerSpans } from '#lib/media/time/speakers.ts';
	import { presentedFrames } from '#lib/media/time/ticker.ts';
	import { viewTransitions } from '#lib/view-transition.svelte.ts';
	import { openFilm } from '#lib/media/video/film.ts';
	import { FilmPlayer } from '#lib/media/video/player.svelte.ts';
	import { outputLatency } from '#lib/media/video/sound.ts';
	import type { Frame } from '#lib/media/video/frames.ts';
	import { ArrowDataPlugin, InteractionManager, type PixiContext } from '../engine/index.ts';
	import ClassPicker from '../ClassPicker.svelte';
	import type { AnnotatorController } from '../controller.svelte.ts';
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
	import {
		nearestUnit,
		secondsOf,
		unitAt,
		unitMiddle,
		unitsIn,
	} from '#lib/media/time/time-base.ts';
	import type { Part } from '../media.ts';

	let {
		controller,
		kind,
		mediaUrl,
		renewMedia,
		currentMedia,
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
	/** The element's own word on its length; `duration`, below, is the recording's. */
	let elementDuration = $state(0);
	let paused = $state(true);
	let volume = $state(1);
	let muted = $state(false);
	let playbackRate = $state(1);
	let mediaError = $state<string | null>(null);

	// The element keeps the link it was given until that link stops serving; then a fresh one takes its place where the
	// playhead was. A link the holder hands down anew replaces either.
	let source = $derived(mediaUrl);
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

	// ── a video's own decoder (path A′), or the element's path for a file it does not take ──
	/** Which path draws a video's frames: being decided, the app's own decoder, or the `<video>` element's. */
	let videoPath = $state<'opening' | 'decoded' | 'element'>(
		untrack(() => kind) === 'video' ? 'opening' : 'element',
	);
	let player = $state.raw<FilmPlayer | null>(null);
	/** Why this video's frames are approximate: the reason its own decoder does not draw them, in an annotator's words,
	 *  and the library's or the browser's own words for it (the note's tooltip). */
	let approximate = $state<string | null>(null);
	let approximateDetail = $state<string | null>(null);
	/** Whether the browser has no decoder for this video's picture (`openFilm`'s `undecodable`). */
	let undecodable = $state(false);
	/** The element's path read the file and found no picture it can show (its `videoWidth` is 0): only its sound plays. */
	let noPicture = $state(false);
	/** Where the element's path opens, after the app's decoder gave the video up: the frame it was on. */
	let resumeAt: number | null = null;
	onMount(() => {
		if (kind !== 'video') return;
		let gone = false;
		let made: FilmPlayer | null = null;
		void openFilm({
			serving: async () => (await currentMedia())?.url ?? null,
			renew: async () => (await renewMedia())?.url ?? null,
		}).then((result) => {
			if (gone) {
				if (result.ok) result.film.dispose();
				return;
			}
			if (result.ok) {
				const p = new FilmPlayer(result.film);
				made = p;
				player = p;
				videoPath = 'decoded';
				// The first frame is the app's to draw, without waiting on the clock element: the one the playhead opens
				// on as far as is known now, else the film's first. Once the element has read its media the playhead is
				// opened again where the tab left it (`opened`), unless the person has moved it.
				void p.seek(untrack(storedPlayhead) ?? untrack(() => focus)?.start ?? 0).then((frame) => {
					if (frame && player === p && !moved) placeClock(frame);
				});
			} else {
				approximate = result.reason;
				approximateDetail = result.detail;
				undecodable = result.undecodable;
				videoPath = 'element';
			}
		});
		return () => {
			gone = true;
			made?.close();
		};
	});

	// The app's decoder gave the video up after it opened (its decoder failed, a read of the file failed, its frames are
	// larger than this GPU's textures): the element's path takes it from the frame it was on, and says why.
	$effect(() => {
		const p = player;
		const failure = p?.failure;
		if (!p || failure == null) return;
		untrack(() => {
			const at = p.current;
			resumeAt = at ? p.inside(at) : (media?.currentTime ?? null);
			p.close();
			player = null;
			approximate = failure;
			videoPath = 'element';
		});
	});
	// The element's path opened after the app's decoder gave up: its `<video>` opens on the frame that decoder was on.
	$effect(() => {
		const el = media;
		if (!(el instanceof HTMLVideoElement) || resumeAt === null) return;
		const at = resumeAt;
		resumeAt = null;
		if (el.readyState >= 1) seekThrough(el, at);
		else {
			const off = on(el, 'loadedmetadata', () => {
				off();
				seekThrough(el, at);
			});
		}
	});

	/** On the element's path, a video whose picture the browser cannot decode plays only its sound (`videoWidth` 0). */
	function onvideometadata(): void {
		if (media instanceof HTMLVideoElement) noPicture = media.videoWidth === 0;
	}

	/** Where `[` and `]` mark at the element's time `t`: on path A′ the unit of the frame being reached or shown, else the
	 *  unit `t` is in. */
	const markUnit = (t: number): number => {
		const at = player?.current;
		return at ? unitOfFrame(at) : toUnit(t);
	};

	/** The unit of the item's base a frame of the film is on: the one whose start is nearest the frame's start. */
	const unitOfFrame = (frame: Frame): number =>
		player ? player.unitOf(frame, controller.clockBase) : controller.timeCursor;

	/** Put the element's clock inside `frame`, so its sound is there and playing again starts on it. */
	function placeClock(frame: Frame): void {
		const p = player;
		if (!p || !media) return;
		const t = p.inside(frame);
		// Already there (or seeking there): another seek to the same moment is no news, and Chromium 159 left an element
		// asked to seek again and again while it read its media seeking for good, measured in the suite.
		if (media.currentTime === t) return;
		seekThrough(media, t);
	}

	/** Whether it has played since it was last paused: a pause then lands on the frame being heard. */
	let playedSince = false;
	/** A press that holds the frame shown paused it (`holdFrame`): the pause stays on that frame. */
	let pauseOnShown = false;

	// Playing on path A′: each animation frame the smoothed clock (the element's, less the sound's output latency) names
	// the frame drawn. Paused, the frame being heard is shown (decoded if it is not held), never one before the frame
	// shown, and the element's clock is put inside it: the sound never goes back to a frame the person did not see.
	$effect(() => {
		const p = player;
		const el = media;
		if (!p || !el) return;
		// Slowed or hurried speech keeps its pitch: how a transcriber listens (the browser's default, stated here).
		el.preservesPitch = true;
		if (paused) {
			untrack(() => {
				const shown = p.shown;
				// The latency is wall time: the film moves through `playbackRate` seconds of it each second.
				const heard = el.currentTime - p.latency * el.playbackRate;
				const onShown = pauseOnShown || !playedSince || !shown;
				p.setPlaying(false);
				playedSince = false;
				pauseOnShown = false;
				if (onShown) {
					if (shown) placeClock(shown);
					return;
				}
				void p.seek(Math.max(heard, p.secondsOf(shown))).then((frame) => {
					if (frame && player === p) placeClock(frame);
				});
			});
			return;
		}
		p.setPlaying(true);
		playedSince = true;
		const latency = outputLatency();
		p.latency = latency;
		// The clock starts where the element was put (inside the frame shown), now, not at the first animation frame,
		// which may come a frame's time later.
		p.clock.observe(el.currentTime, performance.now(), el.playbackRate, true);
		let frame = requestAnimationFrame(function each(now: number) {
			// The element paused before this effect heard of it: the frame shown stays, no frame after it is drawn.
			if (!el.paused) {
				p.clock.observe(el.currentTime, now, el.playbackRate, true);
				p.tick(p.clock.at(now, latency));
			}
			frame = requestAnimationFrame(each);
		});
		return () => cancelAnimationFrame(frame);
	});

	let view = $state<TimeView>(wholeView(0));
	/** Whether the strip shows no closer than it does now: its own word, which the zoom-in control says. */
	let closest = $state(false);
	/** The smallest step of this item's times, in seconds. */
	const unitSeconds = $derived(controller.clockBase.num / controller.clockBase.den);
	/** The strip, whose own zoom every zoom control here takes: it stops where the strip shows no closer. */
	let strip = $state<ReturnType<typeof TimeStrip> | null>(null);
	let snapping = $state(true);
	let looping = $state(false);

	// ── the waveform ──
	const peaksRead = $derived(documentPeaks({ dataset, docId }));
	const peaks = $derived(peaksRead.current);
	const waveform = $derived(peaks?.ok ? peaks.data : null);
	/** How long the recording is (`mediaLength`): what the strip spans, the view opens on and every edit is clamped to. */
	const duration = $derived(mediaLength(elementDuration, waveform));
	const cut = $derived(waveform ? cutNote(waveform, formatClock) : null);
	const waveNote = $derived(
		peaks === undefined
			? 'Reading the waveform…'
			: !peaks.ok
				? `The waveform could not be read: ${peaks.detail}`
				: !peaks.data.audio
					? `This ${noun} has no sound: the time line has no waveform.`
					: peaks.data.cut
						? null
						: null,
	);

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

	/** Where this item's playhead is kept for the tab (`sessionStorage`), so a reload comes back to the frame it was on. */
	const playheadKey = $derived(`workbench.playhead:${annotationsUrl}`);
	function storedPlayhead(): number | null {
		try {
			const raw = sessionStorage.getItem(playheadKey);
			const t = raw === null ? Number.NaN : Number(raw);
			return Number.isFinite(t) && t >= 0 && t <= duration ? t : null;
		} catch {
			return null;
		}
	}

	// The playhead opens where the tab left it, else at the part's start, once the element has read its media.
	let opened = $state(false);
	/** Whether the person has stepped or sought on path A′: the playhead is theirs, not the tab's stored one. */
	let moved = false;
	$effect(() => {
		if (untrack(() => opened) || !(elementDuration > 0)) return;
		opened = true;
		const f = untrack(() => focus);
		const at = untrack(storedPlayhead) ?? f?.start ?? null;
		const p = untrack(() => player);
		if (!p) {
			if (media && at !== null) seekThrough(media, at);
			return;
		}
		// On path A′ the frame is the app's: one the person stepped or sought to already stays, and the element's clock
		// is put inside it; else the playhead opens where the tab left it (the item's key is whole only now).
		const reached = p.current;
		if (moved && reached) placeClock(reached);
		else
			void p.seek(at ?? 0).then((frame) => {
				if (frame && player === p && !moved) placeClock(frame);
			});
	});
	// The view opens on the task's own part, with a little of what is around it, once the recording's length is the one
	// it keeps: the element has read its media and the waveform's read has answered, so a waveform that says the
	// recording is longer than its element does, arriving after the element's metadata, still gives the part's whole
	// stretch.
	let viewOpened = false;
	$effect(() => {
		if (viewOpened || !(elementDuration > 0) || peaks === undefined) return;
		viewOpened = true;
		const c = untrack(() => clip);
		if (c) view = c;
	});
	// Kept as it moves, once the playhead has opened (before that it is the element's 0, not the reader's).
	$effect(() => {
		const t = currentTime;
		if (!opened) return;
		try {
			sessionStorage.setItem(
				untrack(() => playheadKey),
				String(t),
			);
		} catch {
			// A browser that keeps no session storage keeps no playhead; nothing else depends on it.
		}
	});

	// ── a video's frame, through the image stage, and its layer of shapes ──
	let stage: ImageStageContext | null = null;
	let interaction: InteractionManager | undefined;
	let arrow: ArrowDataPlugin | undefined;

	function onstage(ready: ImageStageContext): () => void {
		stage = ready;
		const { app, image, meter } = ready;
		const shapes = new ArrowDataPlugin(app);
		shapes.meter = meter;
		const opening = meter ? perfOpen(meter.name) : null;
		shapes.opening = opening;
		const im = new InteractionManager(app, shapes);
		arrow = shapes;
		interaction = im;
		shapes.setViewport(image.getViewportBounds());
		const ctx: PixiContext = { app, plugins: { image, arrow: shapes, interaction: im } };
		im.setImageSource(null);
		// A box is kept within the picture it is drawn on.
		im.frameOf = () => ({ width: image.imageWidth, height: image.imageHeight });
		im.onGestureStart = holdFrame;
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
			const shown = player?.shown;
			if (shown) controller.setTimeCursor(unitOfFrame(shown));
			else controller.setTimeCursor(toUnit(media?.currentTime ?? 0));
			if (player) image.showFrame();
			else image.showVideoFrame();
			onload?.();
		})();
		// On path A′ each frame drawn is the playhead the shapes are drawn at, in one render of the stage.
		const decoded = player;
		const detach = decoded?.attach(ready.picture);
		if (decoded)
			decoded.onShow = (frame) => {
				if (!alive || !stage) return;
				stage.image.showFrame(() => controller.setTimeCursor(unitOfFrame(frame)));
			};
		else watchFrames();
		return () => {
			gone = true;
			if (decoded) decoded.onShow = null;
			detach?.();
			stage = null;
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
			arrow = undefined;
		};
	}

	/** Each presented frame is drawn on the stage and becomes the playhead the shapes are drawn at, the frame and its
	 *  shapes in one render (`showVideoFrame`): the frame its own time (`mediaTime`) falls in. */
	function watchFrames(): void {
		const video = media as HTMLVideoElement | null;
		if (!video || !('requestVideoFrameCallback' in video)) return;
		const onframe = (now: number, meta: VideoFrameCallbackMetadata) => {
			if (!alive || !stage) return;
			// While a frame is held for a gesture, a frame the element presents is not shown: the picture and the
			// playhead stay on the frame pressed on until the seek back into it lands (`holdFrame`).
			if (heldFrame === null) {
				stage.meter?.request(Math.min(now, meta.presentationTime));
				stage.image.showVideoFrame(() => controller.setTimeCursor(atUnit(meta.mediaTime)));
			}
			video.requestVideoFrameCallback(onframe);
		};
		video.requestVideoFrameCallback(onframe);
	}

	/** How far inside a frame a seek that holds it lands: a seek to the frame's own time can round to the frame before
	 *  it, and the shortest frame the step is measured from is 4 ms. */
	const INTO_FRAME = 0.001;
	/** The time of the frame playback was stopped on for a gesture, until the seek that holds it has landed. */
	let heldFrame: number | null = null;
	/** Whether the element is at, or on its way to, the seek that holds `held`. */
	const holds = (held: number): boolean =>
		Math.abs((media?.currentTime ?? 0) - held - INTO_FRAME) < INTO_FRAME / 2;

	/** A press on the frame that begins a shape, or an edit of one, while the video plays: playback stops on the frame
	 *  the press was made on, which is the frame the shape is saved on. The element's own time has run on past the frame
	 *  it presented last, so it is put back inside that frame, and the playhead stays that frame's own time. A frame
	 *  the element presents meanwhile (one it had queued when it was paused) moves neither the picture nor the
	 *  playhead, so a shape let go before the seek has landed is still saved on the frame pressed on. */
	function holdFrame(): void {
		// A source being renewed is paused by the browser: it must not play on under the gesture once it is back.
		renewSource.stayPaused();
		const video = media;
		if (!video || video.paused || video.ended) return;
		// On path A′ the frame drawn is the playhead already: pausing keeps it, and the clock is put inside it.
		if (player) {
			pauseOnShown = true;
			video.pause();
			return;
		}
		video.pause();
		heldFrame = toSeconds(controller.timeCursor);
		video.currentTime = heldFrame + INTO_FRAME;
	}

	/** A seek begins. One that goes elsewhere than the held frame (a step, a press on the strip) ends the hold: the
	 *  playhead follows the element again. */
	function onseeking(): void {
		if (player) return;
		if (heldFrame !== null && !holds(heldFrame)) heldFrame = null;
	}

	/** A seek lands: the frame it shows is drawn, and the playhead the shapes are drawn at is the element's (a frame
	 *  presented after it refines it to that frame's own time), or, for the seek that holds a frame, that frame's own
	 *  time. A paused seek presents no frame to watch on every browser, so this does not wait for one. */
	function onseeked(): void {
		// On path A′ the frame drawn names the playhead, not the element's clock.
		if (player) return;
		const at = media?.currentTime ?? 0;
		const held = heldFrame;
		heldFrame = null;
		// The held frame is a unit's start; the element's clock is anywhere in the frame it shows.
		const unit = held !== null && holds(held) ? atUnit(held) : toUnit(at);
		if (stage) stage.image.showVideoFrame(() => controller.setTimeCursor(unit));
		else controller.setTimeCursor(unit);
	}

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

	/** Whether this task's regions of time can take a class: an ontology naming no class, or one a segment may take. */
	const segmentsAllowed = $derived(
		controller.classDefs.length === 0 ||
			controller.classDefs.some((c) => c.tools.length === 0 || c.tools.includes('segment')),
	);

	// ── pointer on the strip ──
	/** Pixels on the strip's time axis as seconds at the view as it is: the axis is the strip less its names' gutter. */
	const pxToSeconds = (px: number): number => {
		const axis =
			stripBox?.querySelector<HTMLElement>('[data-testid="time-strip"]')?.clientWidth ?? 0;
		return (px / Math.max(1, axis)) * (view.end - view.start);
	};
	const snap = (t: number, moving: number | null): number =>
		snapping ? snapTo(t, snapTargets(regions, moving, currentTime), pxToSeconds(8)) : t;
	const clampT = (t: number): number => Math.min(Math.max(0, t), duration || 0);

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
			if (
				(hit.area === 'wave' || onRegionLane) &&
				controller.canEditTime &&
				segmentsAllowed &&
				!e.shiftKey
			) {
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
	/** Play, as a key or a button asked. A play that a pause then interrupts (the person's own, a held frame, or the
	 *  browser's when the source fails) is rejected with an `AbortError` that is nobody's to hear; any other refusal is
	 *  the browser's and is left to surface. */
	function play(el: HTMLMediaElement): void {
		el.play().catch((err: unknown) => {
			if (!(err instanceof DOMException && err.name === 'AbortError')) throw err;
		});
	}

	function seek(t: number): void {
		if (!media) return;
		const at = clampT(t);
		const p = player;
		// Paused on path A′ the frame the time falls in is reached, and the element's clock put inside it; playing, the
		// element's clock is moved and names the frame.
		if (p && media.paused) {
			moved = true;
			void p.seek(at).then((frame) => {
				if (frame && player === p) placeClock(frame);
			});
			return;
		}
		if (p) moved = true;
		seekThrough(media, at);
	}

	/** Go to unit `unit` of the playhead's base: a frame's middle on a video, so the element shows that frame whatever
	 *  it rounds the time to; a sample's own moment on a recording. */
	function seekUnit(unit: number): void {
		const base = controller.clockBase;
		const p = player;
		// On path A′ the frame whose own unit it is (the inverse of `unitOfFrame`); on the element's path a frame's middle,
		// so the element shows that frame whatever it rounds the time to.
		if (p && media?.paused) {
			moved = true;
			void p.seekUnit(unit, base).then((frame) => {
				if (frame && player === p) placeClock(frame);
			});
		} else seek(kind === 'video' ? unitMiddle(unit, base) : secondsOf(unit, base));
	}

	const selectedRegion = $derived(
		regions.find((r) => r.index === controller.selectedIndex) ?? null,
	);

	function playRegion(): void {
		const r = selectedRegion;
		if (!r || !media) return;
		seekThrough(media, r.start);
		play(media);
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

	/** Step `n` frames from the one the playhead is on, to the middle of the frame landed on. A video whose dataset
	 *  declares no frame rate has no frame to step to. */
	function stepFrames(n: number): void {
		if (!media) return;
		const p = player;
		if (p) {
			moved = true;
			// On path A′ a step is to the frame beside the one shown in the file's own table, whatever its time.
			renewSource.stayPaused();
			media.pause();
			void p.step(n).then((frame) => {
				if (frame && player === p) placeClock(frame);
			});
			return;
		}
		if (controller.timeBase === null) return;
		renewSource.stayPaused();
		media.pause();
		seekUnit(Math.max(0, controller.timeCursor + n));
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

	// A region marked from the keyboard: `[` at its start, `]` at its end.
	let markedStart = $state<number | null>(null);

	/** Whether a region is held under the pointer: the controller's autosave waits for its release. */
	const holdsRegion = (): boolean => drag !== null;

	/** The time keys (`time-keys.ts`), from the strip or, through the page's handler, from anywhere on the item (the
	 *  frame a box was just drawn on included). True when the key was one of them. */
	function timeKey(e: KeyboardEvent): boolean {
		const target = e.target as HTMLElement | null;
		if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return false;
		// An open class picker takes the keys (the page's handler hands them to it).
		if (e.ctrlKey || e.metaKey || controller.picker) return false;
		const t = media?.currentTime ?? 0;
		const step = kind === 'video' ? 1 : unitsOf(0.01);
		const handled = (): void => {
			e.preventDefault();
			e.stopPropagation();
		};
		switch (e.key) {
			case ' ':
				handled();
				if (e.shiftKey) playRegion();
				else if (media?.paused) play(media);
				else media?.pause();
				return true;
			case 'ArrowLeft':
			case 'ArrowRight': {
				handled();
				const sign = e.key === 'ArrowLeft' ? -1 : 1;
				if (kind === 'video' && !e.shiftKey && !e.altKey) stepFrames(sign);
				else seek(t + sign * (e.shiftKey ? 1 : e.altKey ? 0.01 : 0.1));
				return true;
			}
			// The element's clock, which a seek sets at once: the playhead a key just moved is where [ and ] mark, before
			// the cursor that follows the element has caught up. On path A′ the frame being reached or shown: its unit.
			case '[':
				handled();
				if (selectedRow?.tStart != null) nudge('start', markUnit(t) - selectedRow.tStart);
				else markedStart = markUnit(t);
				return true;
			case ']':
				handled();
				if (selectedRow?.tEnd != null) nudge('end', markUnit(t) - selectedRow.tEnd);
				else if (markedStart !== null && segmentsAllowed) {
					const at = markUnit(t);
					controller.addSegment(Math.min(markedStart, at), Math.max(markedStart, at));
					markedStart = null;
				}
				return true;
			case ',':
			case '.':
				handled();
				nudge('start', (e.key === ',' ? -1 : 1) * (e.altKey ? unitsOf(0.1) : step));
				return true;
			case '<':
			case '>':
				handled();
				nudge('end', (e.key === '<' ? -1 : 1) * (e.altKey ? unitsOf(0.1) : step));
				return true;
			case 'n':
			case 'p': {
				handled();
				const next = neighbour(regions, controller.selectedIndex, e.key === 'n' ? 1 : -1);
				if (next) {
					controller.select(next.index);
					seek(next.start);
					// Brought into view where it is not: the view moves, at the zoom it has.
					strip?.reveal(next.start);
				}
				return true;
			}
			case 'l':
				handled();
				looping = !looping;
				return true;
			case 's':
				handled();
				snapping = !snapping;
				return true;
			case 'o':
				if (kind !== 'video') return false;
				handled();
				controller.toggleOutside();
				return true;
			case 't':
				if (kind !== 'video') return false;
				handled();
				controller.copyToNextFrame();
				stepFrames(1);
				return true;
			case '+':
			case '=':
				handled();
				strip?.zoomBy(1.5, t);
				return true;
			case '-':
				handled();
				strip?.zoomBy(1 / 1.5, t);
				return true;
			case '0':
				handled();
				strip?.showWhole();
				return true;
		}
		return false;
	}

	function onkeydown(e: KeyboardEvent): void {
		timeKey(e);
	}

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
	const rowTops = $derived(
		new Map(layout(stripRows, waveHeight).map(({ top, row }) => [row.id, top])),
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
		title="Pin the selected track's box at this frame, as a keyframe"
		disabled={!editable}
		onclick={() => controller.keyframeHere()}><Diamond class="size-3.5" /></Button
	>
	<Button
		variant="ghost"
		size="icon-xs"
		aria-label="Copy to the next frame"
		title="Copy the selected track's box to the next frame, as a keyframe (T)"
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
		title={out
			? 'The selected track is outside the picture here: bring it back in (O)'
			: 'The selected track leaves the picture here (O)'}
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
	data-path={kind === 'video' ? videoPath : null}
	{onkeydown}
>
	<p id="temporal-keys" class="sr-only">
		Space plays, Shift+Space plays the selected region. Arrows move the playhead{kind === 'video' ? ' a frame' : ' 100 ms'}, Shift a second. {segmentsAllowed
			? 'Drag on the waveform to make a region; [ and ] set its start and end at the playhead; '
			: ''}N and P go to the next and previous region; L loops; S snaps.{kind === 'video'
			? ' T copies the selected track to the next frame; O marks it outside the picture.'
			: ''}
	</p>
	{#if kind === 'video'}
		<!-- The frame, drawn by the shared image stage: from the app's own decoder (path A′), the hidden `<audio>` element
		     its sound and clock; or, for a file that decoder does not take, from the hidden `<video>` element. -->
		<div
			class="bg-muted/40 relative min-h-40 flex-1"
			data-testid="video-frame"
			data-path={videoPath}
			data-frame-seq={player?.shown?.seq ?? null}
		>
			{#if videoPath === 'decoded' && player}
				<audio
					bind:this={media}
					bind:currentTime
					bind:duration={elementDuration}
					bind:paused
					bind:volume
					bind:muted
					bind:playbackRate
					src={source}
					preload="auto"
					class="hidden"
					data-testid="film-clock"
					onerror={onmediaerror}
				></audio>
				<ImageStage
					frames={{ width: player.film.width, height: player.film.height }}
					label={itemName}
					controls
					fitPadding={8}
					perfName="labeling canvas (video)"
					canPan={() => interaction?.currentTool === 'pan'}
					onready={onstage}
					onerror={(failure) => onerror?.(failure.message)}
					onviewport={(bounds) => {
						arrow?.setViewport(bounds);
						interaction?.updateHandles();
					}}
				/>
				{#if player.waiting}
					<p
						class="bg-card/85 text-muted-foreground absolute top-2 left-2 z-20 flex items-center gap-1 rounded px-2 py-1 text-xs"
						role="status"
						data-testid="frame-waiting"
					>
						<LoaderCircle class="size-3.5 animate-spin" aria-hidden="true" /> Decoding the frame…
					</p>
				{/if}
			{:else if videoPath === 'element'}
				<video
					bind:this={media}
					bind:currentTime
					bind:duration={elementDuration}
					bind:paused
					bind:volume
					bind:muted
					bind:playbackRate
					src={source}
					crossorigin="anonymous"
					playsinline
					preload="auto"
					class="hidden"
					{onseeking}
					{onseeked}
					onloadedmetadata={onvideometadata}
					onerror={onmediaerror}
				>
					<track kind="captions" />
				</video>
				{#if media instanceof HTMLVideoElement}
					<ImageStage
						video={media}
						label={itemName}
						controls
						fitPadding={8}
						perfName="labeling canvas (video)"
						canPan={() => interaction?.currentTool === 'pan'}
						onready={onstage}
						onerror={(failure) => onerror?.(failure.message)}
						onviewport={(bounds) => {
							arrow?.setViewport(bounds);
							interaction?.updateHandles();
						}}
					/>
				{/if}
				{#if noPicture}
					<p
						class="bg-card/85 text-muted-foreground absolute top-2 left-2 z-20 max-w-[80%] rounded px-2 py-1 text-xs"
						role="status"
						data-testid="no-picture"
						title={approximateDetail}
					>
						This {noun}’s picture cannot be shown in this browser{undecodable && approximate
							? `: ${approximate}`
							: ''}. Its sound plays.
					</p>
				{:else if approximate}
					<p
						class="bg-card/85 text-muted-foreground absolute top-2 left-2 z-20 max-w-[80%] rounded px-2 py-1 text-xs"
						role="status"
						data-testid="frames-approximate"
						title={approximateDetail}
					>
						Frames are approximate for this {noun}: {approximate}.
					</p>
				{/if}
			{/if}
		</div>
	{:else}
		<audio
			bind:this={media}
			bind:currentTime
			bind:duration={elementDuration}
			bind:paused
			bind:volume
			bind:muted
			bind:playbackRate
			src={source}
			preload="auto"
			class="hidden"
			{onseeking}
			{onseeked}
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
				{#if markedStart !== null}Region from {formatClockTo(
					toSeconds(markedStart),
					clockDecimals(0, unitSeconds),
				)}: press ] at its end.
				{:else if selectedRegion}Region {formatClockRange(
						selectedRegion.start,
						selectedRegion.end,
						unitSeconds,
						1,
					)}{selectedRow?.label ? ` · ${selectedRow.label}` : ''}
				{:else if controller.canEditTime && kind === 'video'}{segmentsAllowed
						? 'Draw a box on the frame, or drag on the waveform to mark a region.'
						: 'Draw a box on the frame: it follows its object through the keyframes you set.'}
				{:else if controller.canEditTime && segmentsAllowed}Drag on the waveform to mark a region.
				{:else if controller.canEditTime}None of this project's classes marks a region of time.
				{:else}{countLine}{/if}
				{#if controller.saveStatus}<span data-testid="temporal-save"> · {controller.saveStatus}</span>{/if}
			</span>
			{#if controller.canEditTime && segmentsAllowed && regions.length === 0 && parts.length > 0}
				<Button variant="outline" size="xs" onclick={importParts} data-testid="import-parts">
					<Rows3 class="size-3.5" /> Start from the {parts.length}
					{kind === 'video' ? 'shots' : 'segments'}
				</Button>
			{/if}
			<Button
				variant={snapping ? 'secondary' : 'ghost'}
				size="xs"
				aria-pressed={snapping}
				title="Snap edges to the playhead and to other regions (S)"
				onclick={() => (snapping = !snapping)}
			>
				<Magnet class="size-3.5" /> Snap
			</Button>
			<Button
				variant={looping ? 'secondary' : 'ghost'}
				size="xs"
				aria-pressed={looping}
				title="Loop the selected region while it plays (L)"
				onclick={() => (looping = !looping)}
			>
				<Repeat class="size-3.5" /> Loop
			</Button>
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
		<div class="min-h-0 shrink overflow-y-auto px-2">
			<TimeStrip
				bind:this={strip}
				{duration}
				{currentTime}
				bind:view
				bind:closest
				base={controller.clockBase}
				selected={stripSelected}
				{waveform}
				{waveNote}
				rows={stripRows}
				{waveHeight}
				playing={!paused}
				clock={() =>
					player && media ? player.clock.at(performance.now()) : (media?.currentTime ?? 0)}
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
		{#if selectedRow && controller.offersTranscription(selectedRow.label) && controller.classDefs.length > 0}
			<label class="flex items-center gap-2 px-3 py-1 text-xs" data-testid="region-transcription">
				<span class="text-muted-foreground shrink-0">Transcription</span>
				<Input
					class="h-7"
					disabled={controller.readOnly !== null}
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
			{currentTime}
			bind:paused
			bind:volume
			bind:muted
			bind:playbackRate
			{duration}
			{noun}
			{clip}
			onseek={seek}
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
