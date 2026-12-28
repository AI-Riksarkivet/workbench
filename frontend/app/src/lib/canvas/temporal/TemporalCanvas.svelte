<script lang="ts">
	// A recording's or a video's labeling canvas: on a video its frame on top, drawn through the shared image stage so
	// zoom, pan and every image tool work on it; under it ONE time strip (`@workbench/timeline`) carrying
	// the waveform, the speakers, the document's segments, the regions drawn here and each track's keyframes; then the
	// shared transport. One playhead for picture and sound, as Label Studio's.
	//
	// REGIONS. Drag on the waveform or an empty region lane to make one; drag an edge to resize it, its body to move it;
	// edges snap to the playhead and to other regions' edges while snapping is on. A new region opens the class picker.
	// Each is a `segment` row in the item's annotations, its time whole samples of the recording (`time_start`,
	// `time_end`, in the time base its dataset declares, `@workbench/timeline/time-base`), saved through the same door, draft and versions as a drawn shape, every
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
	// A VIDEO'S FRAMES are the app's own (path A′, ADR 0045, `@workbench/timeline/film`): read from the file by mediabunny,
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
		LogIn,
		LogOut,
		Magnet,
		Repeat,
		Rows3,
		SkipBack,
		SkipForward,
		StepBack,
		StepForward,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Input } from '@ui-kit/core/input';
	import { readLayer } from '#lib/api/annotations.api.ts';
	import { documentPeaks, documentSpectrogram, spectrogramTile } from '#lib/api/timeline.api.ts';
	import { perfOpen } from '@workbench/gpu/perf';
	import { AnnotationLayer, boxAt, type ImageStageContext } from '@workbench/image';
	import type { MediaLink } from '#lib/api/media-links.svelte.ts';
	import { keepServing, sourceRenewal } from '#lib/media/media-source.ts';
	import {
		ElementTransport,
		MediaTransport,
		Playback,
		presentedFrames,
		soundNotes,
		Sound,
		StripNotes,
		StripZoom,
		TimeStrip,
	} from '@workbench/timeline';
	import TranscriptView from '#lib/media/time/TranscriptView.svelte';
	import {
		layout,
		partsLabel,
		type StripHit,
		type StripRow,
		type StripSpan,
		type Rgba,
		type Grip,
		type TilesNote,
	} from '@workbench/timeline/strip';
	import {
		clockDecimals,
		clampTo,
		formatClockRange,
		formatClockTo,
		mediaLength,
	} from '@workbench/timeline/clock';
	import { spectrogramChoice } from '#lib/media/spectrogram-choice.ts';
	import { seekThrough } from '@workbench/timeline/seek';
	import { follow, wholeView, xOf, type TimeView } from '@workbench/timeline/view';
	import { rgba } from '@workbench/gpu/css-color';
	import { themeRgba } from '@workbench/gpu/theme-colours';
	import { speakerSpans } from '#lib/media/time/speakers.ts';
	import {
		begun,
		dragged,
		edgeAt,
		taken,
		type Drag,
		type DragField,
	} from '@workbench/timeline/drag';
	import { FilmPicture } from '@workbench/timeline/film';
	import { InteractionManager, type EngineContext } from '@workbench/image/edit';
	import ClassPicker from '../ClassPicker.svelte';
	import CornerCount from '../CornerCount.svelte';
	import type { AnnotatorController } from '../controller.svelte.ts';
	import { labelLook, onPicture, styleOf } from '../label-look.svelte.ts';
	import { inOrder, laneOf, neighbour, type Region } from '@workbench/timeline/regions';
	import { KEYFRAMES, keyframeTicks, lifeOf, UNCLASSED } from '#lib/labels/strip-lanes.ts';
	import { namedRegions, regionRows } from '@workbench/timeline/region-rows';
	import { keyframeBeside } from '#lib/labels/tracks.ts';
	import { offersKey, TIME_KEYS } from './time-keys.ts';
	import { controlTakes } from '@workbench/keys/owner';
	import { pressed as isKey } from '@workbench/keys';
	import { nearestUnit, secondsOf, unitAt, unitsIn } from '@workbench/timeline/time-base';
	import type { Part } from '../media.ts';
	import { counted } from '#lib/words.ts';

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
	/** What the item is played by: its element's state and how the playhead moves (`@workbench/timeline`). */
	const playback = new Playback({
		base: () => controller.clockBase,
		cursor: () => controller.timeCursor,
		setCursor: (unit) => controller.setTimeCursor(unit),
		clamp: (seconds): number => clampTo(seconds, duration),
		declared: () => controller.timeBase !== null,
		stayPaused: () => renewSource.stayPaused(),
	});
	playback.onplaced = (seconds, stopped) => {
		keepPlace(seconds);
		// An element that has not read its media tells of no jump: the clock and what is drawn go there now.
		if (!opened) playback.currentTime = seconds;
		strip?.reveal(seconds, stopped);
	};
	const { media, currentTime, paused, transport } = $derived(playback);
	/** Which way a video plays, as its picture says it. */
	let path = $state<'opening' | 'decoded' | 'element'>('opening');
	if (untrack(() => kind) === 'audio') playback.transport = new ElementTransport(playback, 'audio');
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
	const duration = $derived(mediaLength(playback.stated, waveform));
	// ── a recording's spectrogram, under its waveform while the person shows it: its plan, then the tiles its view
	// wants ──
	const spectrogramRead = $derived(
		kind === 'audio' && spectrogramChoice.shown ? documentSpectrogram({ dataset, docId }) : null,
	);
	const spectrogramAnswer = $derived(spectrogramRead?.current);
	const spectrogram = $derived(spectrogramAnswer?.ok ? spectrogramAnswer.data : null);
	const notes = $derived(soundNotes(peaks, spectrogramRead ? spectrogramAnswer : null, noun));
	/** What the strip says of its spectrogram's tiles. */
	let tilesNote = $state<TilesNote | null>(null);
	const readTile = (level: number, tile: number, signal: AbortSignal) =>
		spectrogramTile(dataset, docId, level, tile, signal);

	// ── the annotations: a recording's rows are read here; a video's with its frame, through the stage ──
	let alive = true;
	/** What this canvas attached the controller to: a canvas mounted again (the task page keys it on its task) may attach
	 *  its own before this one is destroyed, and this one must not take that away. A video's engine is let go of by the
	 *  stage that drew with it (`onstage`), before it is destroyed. */
	let attachedTable: unknown = null;
	onDestroy(() => {
		alive = false;
		if (controller.timeKeys === timeKey) controller.timeKeys = null;
		if (controller.seekTime === seekUnit) controller.seekTime = null;
		if (controller.timeGesture === holdsRegion) controller.timeGesture = null;
		// A video's rows outlive the stage that drew them, for the one made after it, and go with this canvas: its stage
		// let go of the engine before this runs, and rows another canvas's engine draws are left alone (`detachTable`).
		if (kind === 'video' || (controller.table !== null && controller.table === attachedTable))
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
		const read = async (): Promise<void> => {
			await controller.granted;
			if (!alive) return;
			const loaded = await readLayer(annotationsUrl);
			if (!alive) return;
			if (!loaded.ok) {
				onerror?.(loaded.detail, loaded.status);
				return;
			}
			controller.attachTable(loaded.data, annotationsUrl);
			attachedTable = controller.table;
			onload?.();
		};
		const readWork = () => void read();
		controller.readWork = readWork;
		readWork();
		return () => {
			if (controller.readWork === readWork) controller.readWork = null;
		};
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
	playback.currentTime = place ?? untrack(() => focus)?.start ?? 0;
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
		if (untrack(() => opened) || !(playback.stated > 0)) return;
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
		if (viewOpened || !(playback.stated > 0) || peaks === undefined) return;
		viewOpened = true;
		untrack(() => {
			if (clip) view = follow(clip, opensAt(duration), duration);
		});
	});

	// ── a video's frame, through the image stage, and its layer of shapes ──
	let interaction: InteractionManager | undefined;
	let labelLayer: AnnotationLayer | undefined;

	function onstage(ready: ImageStageContext): () => void {
		/** What plays the frames this stage draws: the stage is made again when that changes. */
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
		const read = async (): Promise<void> => {
			await controller.granted;
			if (!alive || gone) return;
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
		};
		// A stage made again draws the rows the canvas holds, unsaved edits and all.
		const drawn = controller.attachAgain(ctx);
		const readWork = () => void read();
		controller.readWork = readWork;
		if (!drawn) readWork();
		if (drawn) playing?.shapesLoaded(ready);
		return () => {
			gone = true;
			if (controller.readWork === readWork) controller.readWork = null;
			// The controller lets go of these shapes before they are destroyed: the stage is put away before this canvas's
			// own teardown runs, and a track drawn at the playhead must not be synced onto a destroyed layer. A canvas
			// mounted again in its place has attached its own, which is left alone.
			if (controller.ctx === ctx) controller.detachEngine();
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

	/** The regions the strip draws: all but those of a hidden class or layer. */
	const drawnRegions = $derived(regions.filter((r) => !controller.hiddenShapes.has(r.index)));
	const hiddenRegions = $derived(regions.length - drawnRegions.length);
	/** How many shapes the frame leaves out. */
	const hiddenOnFrame = $derived(
		controller.rows.filter((r) => onPicture(r.shape) && controller.hiddenShapes.has(r.index))
			.length,
	);

	/** A region being drawn, resized or moved, before it is let go. */
	let drag = $state<Drag | null>(null);

	const shown = $derived.by<Region[]>(() => {
		const d = drag;
		if (!d || d.mode === 'moment') return drawnRegions;
		if (d.mode === 'create') return [...drawnRegions, { index: -1, start: d.start, end: d.end }];
		return drawnRegions.map((r) =>
			r.index === d.index ? { ...r, start: d.start, end: d.end } : r,
		);
	});
	const lanes = $derived(laneOf(shown));
	const labels = $derived(new Map(controller.rows.map((r) => [r.index, r.label])));
	const labelOf = (index: number): string => labels.get(index) ?? '';

	/** The regions as they are saved, in order of start: found again when a region changes, never for a view. */
	const ordered = $derived(inOrder(drawnRegions));
	/** The regions in `v` wide enough to carry their class, the one being dragged where the drag has it. */
	function labelled(v: TimeView, width: number): ReturnType<typeof namedRegions> {
		const d = drag && drag.mode !== 'moment' && drag.mode !== 'create' ? drag : null;
		return namedRegions(ordered, v, width, labelOf, d);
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
			const c = colour(controller.classColour.get(track.label) ?? UNCLASSED);
			return {
				id: 'objects',
				label: controller.trackName(track.group),
				height: 22,
				markerNoun: KEYFRAMES,
				edges: true,
				spans: lifeOf(track, toUnit(duration), c, PICK_PRESENCE),
				markers: track.keyframes.map((k) => ({
					key: k.id,
					t: drag?.mode === 'moment' && drag.index === k.index ? atUnit(drag.at) : k.t,
					colour: k.outside ? colour(UNCLASSED) : c,
					pick: k.index,
				})),
			};
		}
		return {
			id: 'objects',
			label: controller.tracks.length > 0 ? 'Keyframes' : 'Objects',
			height: 22,
			markerNoun: KEYFRAMES,
			spans: [],
			markers: keyframeTicks(
				controller.tracks,
				(track) => colour(controller.classColour.get(track.label) ?? UNCLASSED),
				colour(UNCLASSED),
			),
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
		out.push(
			...regionRows(
				shown,
				{ id: 'regions', label: 'Regions', height: 24 },
				(r) => {
					const label = r.index >= 0 ? labelOf(r.index) : '';
					return {
						key: `region:${r.index}`,
						start: atUnit(r.start),
						end: atUnit(r.end),
						colour: colour(controller.classColour.get(label) ?? UNCLASSED),
						label,
						pick: r.index >= 0 ? r.index : undefined,
						hollow: !label,
					};
				},
				lanes,
			),
		);
		// The compared version's regions where they differ from the item's own: one only it has, or one placed or
		// classed otherwise, on lanes of their own under the item's.
		const compared = controller.compareDiff.filter(
			(e) => e.kind !== 'same' && e.theirs?.time && e.theirs.shape === 'segment',
		);
		if (compared.length > 0) {
			const theirs = new Map(compared.map((e) => [e.theirs?.index ?? 0, e]));
			const regionsOf = compared.map((e) => ({
				index: e.theirs?.index ?? 0,
				start: e.theirs?.time?.start ?? 0,
				end: e.theirs?.time?.end ?? 0,
			}));
			const name = controller.compare?.name ?? 'Compared';
			out.push(
				...regionRows(regionsOf, { id: 'compared', label: name, height: 20 }, (r) => ({
					key: `compared:${r.index}`,
					start: atUnit(r.start),
					end: atUnit(r.end),
					colour: colour(theirs.get(r.index)?.kind === 'theirs' ? '#f59e0b' : '#db2777'),
					label: theirs.get(r.index)?.theirs?.label ?? '',
					hollow: true,
				})),
			);
		}
		return out;
	});

	// ── pointer on the strip ──
	/** Pixels on the strip's time axis as seconds at the view as it is. */
	const DRAWN_PX = 4;
	const pxToSeconds = (px: number): number => strip?.secondsIn(px) ?? 0;
	const field = (): DragField => ({
		regions: drawnRegions,
		playhead: currentTime,
		tolerance: snapping ? pxToSeconds(8) : 0,
		duration,
		unit: unitSeconds,
		least: pxToSeconds(DRAWN_PX),
	});

	/** What a press on the strip would do there, as `onpointer` takes it. */
	function grip(hit: StripHit): Grip | null {
		if (hit.area !== 'row') return null;
		if (hit.marker) return controller.canEditTime && !hit.marker.tick ? 'grab' : 'pointer';
		if (!hit.span || !hit.row.startsWith('regions:')) return null;
		if (!controller.canEditTime) return 'pointer';
		return hit.edge ? 'ew-resize' : 'grab';
	}

	function onpointer(
		kindOf: 'down' | 'move' | 'up' | 'cancel',
		hit: StripHit,
		e: PointerEvent,
	): boolean {
		if (kindOf === 'down') {
			const t = clampTo(hit.t, duration);
			if (hit.area === 'row' && hit.marker) {
				const index = Number(controller.rows.find((r) => r.id === hit.marker?.key)?.index);
				if (Number.isFinite(index)) {
					// A tick picks its track; a keyframe of the selected track is taken to drag it in time.
					const ticked = hit.marker.tick === true;
					controller.select(index);
					seekUnit(hit.marker.t);
					if (!ticked && controller.canEditTime)
						drag = { mode: 'moment', index, at: toSeconds(hit.marker.t) };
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
				drag = taken(r, t, hit.edge, field());
				return true;
			}
			const onRegionLane = hit.area === 'row' && hit.row.startsWith('regions:');
			if ((hit.area === 'wave' || onRegionLane) && controller.canMarkTime && !e.shiftKey) {
				drag = begun(t, field());
				return true;
			}
			return false;
		}
		const d = drag;
		if (!d) return false;
		if (kindOf === 'move') {
			drag = dragged(d, hit.t, field());
			return true;
		}
		drag = null;
		// A pointer the browser took away let go of nothing: what it held stays as it was.
		if (kindOf === 'cancel') return true;
		if (d.mode === 'create') {
			// A press with no drag is a click: it seeks rather than making a region nobody can see.
			if (d.end - d.start < pxToSeconds(DRAWN_PX)) seek(d.from);
			else controller.addSegment(atUnit(d.start), atUnit(d.end));
		} else if (d.mode === 'moment') controller.retimeKeyframe(d.index, atUnit(d.at));
		else controller.updateSegmentTime(d.index, atUnit(d.start), atUnit(d.end));
		return true;
	}

	// ── playback ──
	function seek(t: number): void {
		transport?.seek(clampTo(t, duration));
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

	/** Put the selected region's `edge` at `unit`, the playhead's, or say why it cannot be there. */
	function putEdge(edge: 'start' | 'end', unit: number): void {
		const r = selectedRow;
		if (!r || r.tStart === null || r.tEnd === null) return;
		const to = edgeAt({ start: r.tStart, end: r.tEnd }, edge, unit, 'region');
		if (typeof to === 'string') controller.notice = { tone: 'error', text: to };
		else controller.updateSegmentTime(r.index, to.start, to.end);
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
		// What the pointer holds is given up first, whatever else Escape would let go of: it stays as it was.
		if (drag !== null && isKey(e, TIME_KEYS.letGo)) {
			e.preventDefault();
			e.stopPropagation();
			drag = null;
			return true;
		}
		// An open class picker takes the keys (the page's handler hands them to it).
		// So has a button that opens something, which answers Space as it comes down.
		if (controller.picker || e.defaultPrevented || e.ctrlKey || e.metaKey || controlTakes(e))
			return false;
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
				if (selectedRow?.tStart != null) putEdge('start', markUnit(t));
				else if (controller.canMarkTime) markedStart = markUnit(t);
				return true;
			case 'end':
				handled();
				if (selectedRow?.tEnd != null) putEdge('end', markUnit(t));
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
					drawnRegions,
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
		const tracks = controller.tracks.length;
		if (kind !== 'video') return counted(regions.length, 'region');
		if (regions.length === 0) return counted(tracks, 'track');
		return `${counted(tracks, 'track')} · ${counted(regions.length, 'region')}`;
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
	<span class="w-2" aria-hidden="true"></span>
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
	data-ready={controller.table !== null && opened ? 'true' : 'false'}
	aria-busy={(controller.table === null && !controller.withheld) || !opened}
	data-path={kind === 'video' ? path : null}
	{onkeydown}
>
	<p id="temporal-keys" class="sr-only">{keysSaid}</p>
	{#if kind === 'video'}
		<!-- The frame, drawn by the shared image stage: from the app's own decoder (path A′), a hidden `<audio>` element its
		     sound and clock; or, for a file that decoder does not take, from a hidden `<video>` element. -->
		<FilmPicture
			{playback}
			src={source}
			link={{
				serving: async () => (await currentMedia())?.url ?? null,
				renew: async () => (await renewMedia())?.url ?? null,
			}}
			bind:path
			opensAt={() => place ?? focus?.start ?? 0}
			label={itemName}
			perfName="labeling canvas (video)"
			perfRebuilds
			canPan={() => interaction?.currentTool === 'pan'}
			onready={onstage}
			{onmediaerror}
			onerror={(failure) => {
				// No device is the stage's own to say, beside its Try again: the item did not fail to load.
				if (failure.kind === 'load') onerror?.(failure.message);
			}}
			onviewport={(bounds) => {
				labelLayer?.setViewport(bounds);
				interaction?.updateHandles();
			}}
			class="min-h-40 flex-1"
		>
			{#if hiddenOnFrame > 0}
				<CornerCount text="{hiddenOnFrame} hidden" data-testid="hidden-count" />
			{/if}
		</FilmPicture>
	{:else}
		<Sound {playback} src={source} onerror={onmediaerror} />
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
			{#if hiddenRegions > 0}
				<span class="text-muted-foreground shrink-0 tabular-nums" data-testid="regions-hidden"
					>{hiddenRegions} hidden</span
				>
			{/if}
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
			<StripZoom {strip} {closest} at={currentTime} data-testid="temporal-zoom-in" />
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
				choice={spectrogramChoice}
				{readTile}
				bind:tilesNote
				playing={!paused}
				clock={() => transport?.moment() ?? 0}
				ticker={kind === 'video' && media instanceof HTMLVideoElement
					? presentedFrames(media)
					: undefined}
				onseek={seek}
				{onpointer}
				{grip}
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
		<StripNotes {waveform} {spectrogram} {tilesNote} whose="the viewer's" class="px-3" />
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
			bind:paused={playback.paused}
			bind:volume={playback.volume}
			bind:muted={playback.muted}
			bind:playbackRate={playback.playbackRate}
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
