<script lang="ts" module>
	/** Where the player was in the item it played, and whether it played: the dock remounts a panel it maximizes,
	 *  restores or pops out (`Dock.svelte`'s panel rule), and the player mounted again for the same item goes on from
	 *  there rather than from the item's start. Read once, by the next player mounted. */
	let playhead: { item: string; time: number; playing: boolean } | null = null;
</script>

<script lang="ts">
	/**
	 * The viewer of the item the reader opened, one layout for every kind: a header that says what is open and where
	 * in it the reader is (a page of a document, a moment of a recording), the media filling the height left, the
	 * transport for anything that plays, the views synced to it that the dataset declares (transcript, speakers), and
	 * the item's metadata.
	 *
	 * The viewers themselves are the app's shared ones (`#lib/media`): the still on the WebGPU image stage, the
	 * transport and the transcript on the recording's time axis. This pane is what the explorer adds: which rows are
	 * a document's pages and segments, the signed links, the speakers, the failures and how to ask again.
	 */
	import { FULLSCREEN, PAGE_KEYS, PLAY_KEYS, playerShortcuts } from '../dataset-keys.ts';
	import { controlTakes } from '@workbench/keys/owner';
	import { pressed } from '@workbench/keys';
	import { shortcuts } from '#lib/shell/shortcuts.svelte.ts';
	import { onDestroy, untrack } from 'svelte';
	import {
		type Hit,
		activeView,
		alignmentsOf,
		NO_TURNS,
		viewForHit,
	} from '@workbench/explorer-api';
	import { frameLink, mediaLink, resolveFrame, resolveMedia } from '#lib/explore/media.ts';
	import { sourceRenewal } from '#lib/media/media-source.ts';
	import { documentChunks, documentRow, speakerTurns } from '#lib/api/explore.api.ts';
	import { fmtTime, hitKey, mediaNoun, queryTerms } from '#lib/explore/utils.ts';
	import { fieldColumnKey } from '#lib/explore/columns.ts';
	import { searchOf } from '#lib/explore/filters/item-columns.ts';
	import {
		openedKey,
		pageShown,
		partIndexOf,
		partShown,
		turnedTo,
	} from '#lib/explore/doc-parts.ts';
	import {
		AudioLines,
		ChevronLeft,
		ChevronRight,
		FileText,
		Maximize2,
		Minimize2,
		MousePointerClick,
		PanelRightClose,
		PanelRightOpen,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core';
	import * as Empty from '@ui-kit/core/empty';
	import * as Collapsible from '@ui-kit/core/collapsible';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import { Spinner } from '@ui-kit/core/spinner';
	import { itemTitle, WHOLE_DOCUMENT } from '#lib/item-name.ts';
	import { panesFor, shownTab } from '#lib/explore/pane-capabilities.ts';
	import DiarizationTimeline from '#lib/explore/components/diarization-timeline.svelte';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
	import { failureText, mayPass, refusesRequest, statusOf } from '#lib/failure.ts';
	import { page as shownPage } from '$app/state';
	import FitItem from '#lib/dock/FitItem.svelte';
	import { fitRow, useFit } from '#lib/dock/fit.svelte.ts';
	import { slowTime } from '#lib/dock/panel-footer.ts';
	import SlowLoad from '#lib/dock/SlowLoad.svelte';
	import ItemText from '#lib/explore/components/ItemText.svelte';
	import NoSuchItem from '#lib/explore/components/NoSuchItem.svelte';
	import LabelFacts from '#lib/explore/components/LabelFacts.svelte';
	import LabelList from '#lib/explore/components/LabelList.svelte';
	import LabelsMenu from '#lib/explore/components/LabelsMenu.svelte';
	import { itemRow, missingItem } from '#lib/explore/item-row.ts';
	import { labelAt } from '#lib/explore/drawn-labels.ts';
	import { labelsShown } from '#lib/explore/labels.svelte.ts';
	import { LabelsOnPicture, type PointedLabel } from '#lib/explore/labels-on-picture.svelte.ts';
	import { labelRows, labelUnder, regionRowOf } from '#lib/explore/labels-on-strip.ts';
	import PointerCard from '@workbench/gpu/PointerCard.svelte';
	import { namedRegions } from '@workbench/timeline/region-rows';
	import VersionGoneNote from '#lib/dock/VersionGoneNote.svelte';
	import {
		LabelledImage,
		type PointedLabel as LabelUnder,
		type ImageStageContext,
		type ImageStageFailure,
	} from '@workbench/image';
	import {
		MediaTransport,
		Playback,
		presentedFrames,
		soundNotes,
		TimeStrip,
		StripNotes,
	} from '@workbench/timeline';
	import {
		partsLabel,
		type StripHit,
		type StripRow,
		type TilesNote,
	} from '@workbench/timeline/strip';
	import { speakerSpans } from '#lib/media/time/speakers.ts';
	import { themeRgba } from '@workbench/gpu/theme-colours';
	import {
		MICROSECONDS,
		nearestUnit,
		unitMiddle,
		type TimeBase,
	} from '@workbench/timeline/time-base';
	import { wholeView } from '@workbench/timeline/view';
	import { documentPeaks, documentSpectrogram, spectrogramTile } from '#lib/api/timeline.api.ts';
	import TranscriptView, { type TranscriptLine } from '#lib/media/time/TranscriptView.svelte';
	import { clampTo, mediaLength, spanAt, type Span } from '@workbench/timeline/clock';
	import { seekThrough } from '@workbench/timeline/seek';
	import { spectrogramChoice } from '#lib/media/spectrogram-choice.ts';
	import { on } from 'svelte/events';

	type Props = {
		hit: Hit | null;
		query?: string;
		/** What the empty player tells the reader to do, in the words of the page it is on. */
		idle?: string;
	};
	let { hit, query = '', idle = 'Select a result to open it here.' }: Props = $props();

	/** The view THIS hit is rendered through: a fused result set carries rows of several datasets, and each names its
	 *  own (`_dataset`, stamped by search). A hit that names none is the active dataset's. */
	const view = $derived(hit ? viewForHit(hit) : activeView());
	const mediaKind = $derived(view.mediaKind);
	const noun = $derived(mediaNoun(mediaKind));
	const plays = $derived(mediaKind === 'audio' || mediaKind === 'video');
	// Which views this dataset may show, from what it DECLARES: a still has no time axis, no transcript, no speakers.
	const panes = $derived(panesFor(view));

	// ── the document's parts: its pages, or a recording's segments, in order ──
	const docKey = $derived(hit ? { dataset: view.id, docId: view.docId(hit) } : null);
	// A dataset with nothing to search lists no parts: the document is all there is.
	const chunksRead = $derived(
		docKey && view.defaultSearchTable !== null ? documentChunks(docKey) : null,
	);
	// The parts the transcript and the pager list: one object for each, built from the answer's columns.
	const docChunks = $derived<Hit[]>(chunksRead?.current?.rows.objects() ?? []);
	const turnsRead = $derived(docKey && panes.speakers ? speakerTurns(docKey) : null);
	const diarTurns = $derived(turnsRead?.current?.turns ?? NO_TURNS);
	/** Where the opened row is among its document's parts; -1 when the document does not list it. */
	const hitPart = $derived(hit ? partIndexOf(view, docChunks, hit) : -1);

	// ── pages: a still-image document is read a page at a time, in the order its rows are listed ──
	/** Which opened row the pager's memory is for: the pane mounts again when the dock moves or maximizes it, and
	 *  the reader stays on the page they turned to. */
	const opened = $derived(hit ? openedKey(view, hit) : '');
	/** Where a player before this one left the same item, taken when this one mounts (`playhead`). */
	let resume = untrack(() => {
		const kept = playhead;
		playhead = null;
		return kept !== null && kept.item === opened ? kept : null;
	});
	/** Where this player was asked to go on from and has not yet put the item: kept for the next player when this one
	 *  goes before the media's metadata came (a quick maximize and restore). */
	let carried: { item: string; time: number; playing: boolean } | null = null;
	onDestroy(() => {
		if (!placed && carried !== null) playhead = carried;
	});
	/** The page shown, an index into the document's parts; -1 shows the opened row itself (its document lists no
	 *  parts, or not this one). A newly opened row starts on its own page. */
	const page = $derived(hit ? pageShown(view, docChunks, hit, opened) : -1);
	const pageCount = $derived(page >= 0 ? docChunks.length : 0);
	/** The row the still shows: the page's own keys over the opened row's document and dataset. */
	// The open row with its document's own fields under it. A row opened from an address is built from its keys alone
	// (`explore.openLinked`) and would be named by its id, with no details: its document's fields are read then (the
	// gallery's, `documentRow`, where the dataset declares a document; else its own row's), and anything the hit
	// itself says wins.
	const untitled = $derived(
		hit !== null && view.titleFields.every((field) => hit[field] == null || hit[field] === ''),
	);
	const docRead = $derived(
		untitled && docKey && view.descriptor.declared.document ? documentRow(docKey) : null,
	);
	/** The own row of an item opened from an address: of one its document's parts do not list, to say whether the dataset
	 *  has such an item at all (one a list answered is there), and of one with no document declared, whose title it says. */
	const itemRead = $derived(
		hit !== null &&
			untitled &&
			chunksRead !== null &&
			!chunksRead.loading &&
			(hitPart < 0 || !view.descriptor.declared.document)
			? itemRow(view, hit)
			: null,
	);
	const missing = $derived(hit ? missingItem(view, hit, itemRead) : null);
	const own = $derived(missing === null ? itemRead?.current?.rows.objects()[0] : undefined);
	const described = $derived(hit ? { ...docChunks[0], ...docRead?.current, ...own, ...hit } : hit);
	const shownRow = $derived(described && partShown(view, docChunks, described, page));

	function goToPage(i: number): void {
		if (pageCount === 0) return;
		turnedTo.set(opened, Math.min(pageCount - 1, Math.max(0, i)));
	}

	// ── links: each a signed one (media elements send no token), or the viewer's reason when it named none ──
	const media = $derived(hit && plays ? mediaLink(hit) : undefined);
	const frame = $derived(shownRow && mediaKind === 'image' ? frameLink(shownRow) : undefined);

	// The playing element keeps ONE source per document (`media-source.ts`): the loader renews its links on its own
	// schedule, and following each renewal would restart playback. The first link for a document is latched here; a
	// later one replaces it only when the element's source stopped serving.
	const mediaKey = $derived(hit ? `${view.id}\u0000${view.docId(hit)}` : null);
	let source = $state<{ key: string; url: string } | null>(null);
	$effect(() => {
		const key = mediaKey;
		const url = media?.url;
		if (key !== null && url && untrack(() => source?.key) !== key) source = { key, url };
	});
	const mediaSrc = $derived(source !== null && source.key === mediaKey ? source.url : undefined);
	/** The element's source stopped serving: a fresh link for the document it plays, swapped in where playback was
	 *  (`media-source.ts`). Each document has a renewal of its own, so one document's fresh link says nothing of the
	 *  next one's, and a link signed for a document the pane has since left is not swapped in. */
	const renewSource = $derived.by(() => {
		const key = mediaKey;
		return sourceRenewal(
			async () => {
				const h = hit;
				if (!h || key === null || key !== mediaKey) return null;
				const link = await resolveMedia(h, true);
				return key === mediaKey ? link : null;
			},
			(url) => {
				if (key !== null) source = { key, url };
			},
		);
	});

	const shownLink = $derived(mediaKind === 'image' ? frame : media);
	const linkFailure = $derived(shownLink?.url === null ? shownLink.detail : null);
	/** A read of the item met a version cleanup removed: the pane says so once, in place of the item, with the page's
	 *  Refresh (`VersionGoneNote`), and shows nothing read at that version. */
	const gone = $derived(
		[chunksRead?.error, turnsRead?.error, docRead?.error].some(isVersionGone) ||
			(shownLink?.url === null && shownLink.gone === true),
	);

	/** Why a document's pages could not be listed: its one page shown then stands for all of them. */
	const pagesFailure = $derived(
		mediaKind === 'image' && !gone && !chunksRead?.current ? (chunksRead?.error ?? null) : null,
	);
	/** How long the slowest of the item's own reads took, once none is still out. */
	const loadMs = $derived.by((): number | null => {
		const reads = [chunksRead, turnsRead, docRead].filter((read) => read !== null);
		return reads.some((read) => read.loading)
			? null
			: Math.max(...reads.map((read) => read.ms ?? 0), 0);
	});
	/** Whether the stage has not drawn the picture last asked for yet. */
	let undrawn = $derived.by((): boolean => {
		void [frame?.url, mediaSrc];
		return true;
	});

	// A picture that did not load is that picture's, so a new one clears it. No WebGPU is said by the stage itself,
	// which stays in the page beside its Try again, so a device that comes draws it.
	let pictureFailure = $derived.by((): string | null => {
		void frame?.url;
		return null;
	});
	/** What holds the picture's stage. */
	let pictureEl = $state<HTMLElement | null>(null);
	function onStageError(failure: ImageStageFailure): void {
		if (failure.kind !== 'load') return;
		// What is said of it stands in the stage's place, and the focus the stage or its controls had goes to the viewer.
		if (pictureEl?.contains(pictureEl.ownerDocument.activeElement)) root?.focus();
		pictureFailure = failure.message;
	}

	/** Read again everything the pane shows for the hit: its media link, its parts and its speaker turns. */
	function retryAll(): void {
		const h = shownRow;
		if (!h) return;
		mediaError = null;
		pictureFailure = null;
		void (mediaKind === 'image' ? resolveFrame(h, true) : resolveMedia(h, true));
		void chunksRead?.refresh();
		if (panes.speakers) void turnsRead?.refresh();
	}

	// What the synced views could not read, in the reader's words: the parts feed the scrubber's segments and the
	// transcript, the turns the Speakers tab. A read the dataset does not use is no failure of this item.
	const viewsFailure = $derived.by((): { what: string; detail: string; status: number } | null => {
		if (gone) return null;
		const chunks = panes.timeline || panes.transcript ? chunksRead?.error : undefined;
		const turns = panes.speakers ? turnsRead?.error : undefined;
		const failed = [chunks, turns].filter((err) => err !== undefined);
		if (failed.length === 0) return null;
		const views =
			chunks === undefined
				? 'speakers'
				: turns === undefined
					? 'transcript and segments'
					: 'transcript, segments and speakers';
		const statuses = failed.map((err) => statusOf(err) ?? 0);
		return {
			what: `This item's ${views} could not be loaded.`,
			detail: failed.map(failureText).join('; '),
			// They are read again together, which is worth offering while either may pass.
			status: statuses.find(mayPass) ?? statuses[0]!,
		};
	});

	// ── time: what the item is played by, whose element's state the transport and the synced views show ──
	const playback = new Playback({
		base: () => stripBase,
		// The strip's base is its waveform's samples: how long a film's frame is, the player is not told.
		declared: () => false,
		clamp: (t): number => clampTo(t, duration),
	});
	/** The strip shows the playhead where it was put, and where the element stopped, a little past where the strip last
	 *  drew it. */
	playback.onplaced = (t, stopped) => strip?.reveal(t, stopped);
	const { media: mediaEl, currentTime, paused } = $derived(playback);
	let mediaError = $state<string | null>(null);
	/** Whether the item opened is where this player put it, so where it is now is worth keeping (`playhead`). */
	let placed = $state(false);
	/** The bar of the recording's controls, whose sound button M presses. */
	let bar = $state<ReturnType<typeof MediaTransport> | null>(null);

	/** The document's timed parts, as the scrubber's segments, each with its index among the parts. */
	const timed = $derived.by((): (Span & { part: number })[] => {
		const out: (Span & { part: number })[] = [];
		docChunks.forEach((c, part) => {
			const t = view.time(c);
			if (t) out.push({ start: t.start, end: t.end, part });
		});
		return out;
	});

	/** The part the playhead is in: the timed part that holds it (or, in a gap, the last one before it); before the
	 *  playhead moves, the part the reader opened, so the right segment shows the moment a row opens. */
	const currentPart = $derived.by((): number => {
		if (docChunks.length === 0) return -1;
		const i = spanAt(timed, currentTime);
		if (i >= 0 && (currentTime > 0 || hitPart < 0)) return timed[i]?.part ?? -1;
		return hitPart >= 0 ? hitPart : 0;
	});
	const currentSegment = $derived(timed.findIndex((s) => s.part === currentPart));

	// ── the time strip: the recording's waveform and its segments on one axis, the labeling canvas's own, read-only ──
	const peaksRead = $derived(
		hit && plays ? documentPeaks({ dataset: view.id, docId: view.docId(hit) }) : null,
	);
	const wave = $derived(peaksRead?.current?.ok ? peaksRead.current.data : null);
	/** How long the recording is (`mediaLength`): what the strip, the transport and the skips are bounded by. */
	const duration = $derived(mediaLength(playback.stated, wave));
	// A recording's spectrogram, under its waveform, while the person shows it: its plan, then the tiles its view
	// wants.
	const spectrogramRead = $derived(
		hit && plays && mediaKind === 'audio' && spectrogramChoice.shown
			? documentSpectrogram({ dataset: view.id, docId: view.docId(hit) })
			: null,
	);
	const spectrogram = $derived(spectrogramRead?.current?.ok ? spectrogramRead.current.data : null);
	const notes = $derived(
		soundNotes(peaksRead?.current, spectrogramRead ? spectrogramRead.current : null, noun),
	);
	/** What the strip says of its spectrogram's tiles. */
	let tilesNote = $state<TilesNote | null>(null);
	const readTile = $derived.by(() => {
		const dataset = view.id;
		const doc = hit ? view.docId(hit) : null;
		return doc === null
			? undefined
			: (level: number, tile: number, signal: AbortSignal) =>
					spectrogramTile(dataset, doc, level, tile, signal);
	});
	let stripView = $state(wholeView(0));
	/** The strip, which shows a place the playhead is put at. */
	let strip = $state<ReturnType<typeof TimeStrip> | null>(null);
	/** What the strip's rows are counted in: the recording's own samples once its waveform names their rate, and the
	 *  microsecond until then. */
	const stripBase = $derived<TimeBase>(
		wave && wave.audio ? { num: 1, den: wave.sampleRate } : MICROSECONDS,
	);
	/** The rows under the waveform: the speaker turns on one row, where the dataset declares them; then the parts,
	 *  named for what they hold (the transcript's lines, or stretches), in the strip's own part tones, the playing one
	 *  outlined. */
	const stripRows = $derived.by<StripRow[]>(() => {
		const out: StripRow[] = [];
		if (diarTurns.length > 0)
			out.push({
				id: 'speakers',
				label: 'Speakers',
				height: 16,
				turns: true,
				noun: ['turn', 'turns'],
				spans: speakerSpans(diarTurns, (token) => themeRgba(token, '#888888'), stripBase),
			});
		if (timed.length > 0)
			out.push({
				id: 'parts',
				label: partsLabel(lines),
				height: 22,
				noun: ['segment', 'segments'],
				spans: timed.map((s, i) => ({
					key: `part:${s.part}`,
					start: nearestUnit(s.start, stripBase),
					end: nearestUnit(s.end, stripBase),
					pick: i,
				})),
			});
		out.push(...labelRows(shownLabels.drawn, stripBase));
		return out;
	});

	// ── the labels published from the dataset, those a reader turned on, on the item open (`labels.svelte.ts`) ──
	/** Why this dataset has no published labels to show, as its facts say. */
	const labelsOff = $derived(
		shownPage.data.facts?.id === view.id ? (shownPage.data.facts.labels_off ?? null) : null,
	);
	/** A recording or a film is one time line, so its labels are its whole document's; a page's are its own. */
	const shownLabels = labelsShown(() =>
		shownRow === null || gone || labelsOff !== null
			? null
			: {
					dataset: view.id,
					key: view.keyFields.map((field) => String(shownRow[field] ?? '')),
					search: searchOf(view, shownRow),
					document: plays,
				},
	);
	const onPicture = new LabelsOnPicture();
	$effect(() => onPicture.draw(undrawn ? [] : shownLabels.drawn));
	/** The label the list points at. */
	let lit = $state.raw<PointedLabel | null>(null);
	function light(label: PointedLabel | null): void {
		lit = label;
		onPicture.light(label);
	}
	/** Go to a label's moment: to the middle of a film's frame, which no rounding of the element's clock leaves. */
	function seekLabel(seconds: number): void {
		const base = shownLabels.drawn[0]?.base;
		seek(mediaKind === 'video' && base ? unitMiddle(nearestUnit(seconds, base), base) : seconds);
	}
	/** What the pointer is on, on the strip. */
	let stripHover = $state.raw<{ hit: StripHit; x: number; y: number } | null>(null);
	const stripLabel = $derived.by(() => {
		const under = labelUnder(shownLabels.drawn, stripHover?.hit ?? null);
		return under ? labelAt(shownLabels.drawn, under) : null;
	});
	const regionNames = $derived(
		shownLabels.drawn.map((drawn, i) => ({ drawn, rowOf: regionRowOf(drawn, i) })),
	);
	const fit = useFit();
	/** The room a label's card beside the strip is given, in pixels. */
	const CARD_ROOM = 240;
	/** The dataset holds an item's words and no media of it: the Player shows them, the hit's, else (one opened from an
	 *  address is its keys alone) its own row's among its document's. Null until they are read. */
	const itemText = $derived.by(() => {
		if (hit === null || mediaKind === 'image' || plays) return null;
		return view.body(hit) || (docChunks[hitPart] ? view.body(docChunks[hitPart]) : null);
	});

	// ── a video's frames, drawn by the shared image stage from the hidden element ──
	let videoStage: ImageStageContext | null = null;
	function onVideoStage(stage: ImageStageContext): () => void {
		videoStage = stage;
		onPicture.at(mediaEl?.currentTime ?? 0);
		const el = mediaEl;
		let alive = true;
		if (el instanceof HTMLVideoElement && 'requestVideoFrameCallback' in el) {
			const onframe = (now: number, meta: VideoFrameCallbackMetadata) => {
				if (!alive) return;
				stage.meter?.request(Math.min(now, meta.presentationTime));
				stage.image.showVideoFrame();
				onPicture.presented(meta.mediaTime);
				el.requestVideoFrameCallback(onframe);
			};
			el.requestVideoFrameCallback(onframe);
		}
		return () => {
			alive = false;
			videoStage = null;
		};
	}

	// The playing segment's span, for the speakers' segment zoom; the opened row's before the parts are read.
	const segmentSpan = $derived.by((): Span | null => {
		const c = docChunks[currentPart] ?? hit;
		return c ? viewForHit(c).time(c) : null;
	});

	/** The transcript: each part's aligned lines, or its text over its span when it has no alignment. */
	const lines = $derived.by((): TranscriptLine[] => {
		const out: TranscriptLine[] = [];
		docChunks.forEach((c, part) => {
			const key = hitKey(c);
			const aligned = alignmentsOf(c);
			if (aligned.length > 0) {
				aligned.forEach((a, i) => out.push({ ...a, key: `${part}:${key}:${i}` }));
				return;
			}
			const t = view.time(c);
			const text = view.body(c);
			if (t && text) out.push({ key: `${part}:${key}`, start: t.start, end: t.end, text });
		});
		return out;
	});
	const terms = $derived(new Set(queryTerms(query)));

	// Which synced view shows under the media; the element stays mounted across tabs, so playback and position never
	// reset. The tab SHOWN is derived from the pick and what the dataset offers.
	let tab = $state<'transcript' | 'speakers'>('transcript');
	const shown = $derived(shownTab(tab, panes));

	// Whether the reader folded the synced views away to give the picture their width: theirs, kept in this browser.
	const FOLD_KEY = 'workbench.player.views-folded';
	let folded = $state(readFolded());
	function readFolded(): boolean {
		try {
			return localStorage.getItem(FOLD_KEY) === '1';
		} catch {
			return false;
		}
	}
	function toggleFolded(): void {
		folded = !folded;
		try {
			if (folded) localStorage.setItem(FOLD_KEY, '1');
			else localStorage.removeItem(FOLD_KEY);
		} catch {
			// A browser that keeps no storage folds for this page only.
		}
	}

	const seek = (t: number) => playback.transport?.seek(t);

	/** Jump there and play: a transcript line, a speaker's turn. */
	const seekTo = (t: number) => {
		if (!mediaEl) return;
		seek(t);
		playback.paused = false;
	};

	// ── fullscreen: the whole viewer, so the transport and the captions come along ──
	let root = $state<HTMLDivElement | null>(null);
	let isFullscreen = $state(false);
	/** Whether the list of the item's labels stands open: folded as the viewer fills the screen. */
	let labelsOpen = $state(false);
	const toggleFullscreen = () => {
		if (document.fullscreenElement) void document.exitFullscreen();
		else void root?.requestFullscreen();
	};
	const onFullscreenChange = () => {
		isFullscreen = root !== null && document.fullscreenElement === root;
		if (isFullscreen) labelsOpen = false;
	};
	/** Whether the synced views are on screen: a recording's, unless a video fills the screen. */
	const synced = $derived(
		plays && !(isFullscreen && mediaKind === 'video') && (shown !== null || viewsFailure !== null),
	);

	// ── the header: what is open, and where in it ──
	const title = $derived(shownRow ? itemTitle(view, shownRow) : '');
	const position = $derived.by((): string => {
		if (mediaKind === 'image') return pageCount > 1 ? `Page ${page + 1} of ${pageCount}` : '';
		if (!plays) return '';
		const at = fmtTime(currentTime);
		return timed.length > 1 && currentSegment >= 0
			? `Segment ${currentSegment + 1} of ${timed.length} · ${at}`
			: at;
	});
	const pictureLabel = $derived(
		pageCount > 1 ? `${title}, page ${page + 1} of ${pageCount}` : title,
	);

	// ── the keyboard, on the focused viewer ──
	$effect(() =>
		shortcuts.offer(() =>
			playerShortcuts(
				!hit
					? null
					: plays
						? 'time'
						: mediaKind !== 'image'
							? null
							: pageCount > 1
								? 'pages'
								: 'picture',
			),
		),
	);
	// A control that takes the key itself (a button's Space, the scrubber's arrows) keeps it; the rest are the viewer's:
	// the arrows and Page Up/Down turn a document's pages (the image stage keeps the arrows while the picture
	// overflows, to pan), Space plays and pauses, the arrows step five seconds, M mutes, F goes fullscreen.
	function onkeydown(e: KeyboardEvent): void {
		if (!hit || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
		const target = e.target instanceof Element ? e.target : null;
		const button = target?.closest('button, a') ?? null;
		// The keys a control takes for itself: a field's or a slider's, and a button's Space.
		const taken = controlTakes(e) || (e.key === ' ' && button !== null);
		const control = target?.closest('button, a, input, textarea, select, [role="slider"]') ?? null;
		// Escape on a control of the header is done with the control, not with the item, which the page closes on an Escape
		// nothing took: it gives the focus back to the viewer. An open popup's own is the popup's.
		if (e.key === 'Escape') {
			if (control === null || !control.closest('header') || control.ariaExpanded === 'true') return;
			root?.focus();
		} else if (pressed(e, FULLSCREEN)) {
			if (control !== null && control.matches('input, textarea')) return;
			toggleFullscreen();
		} else if (mediaKind === 'image') {
			const step = pressed(e, PAGE_KEYS.next) ? 1 : pressed(e, PAGE_KEYS.previous) ? -1 : null;
			if (pageCount <= 1 || taken) return;
			if (step !== null) goToPage(page + step);
			else if (pressed(e, PAGE_KEYS.first)) goToPage(0);
			else if (pressed(e, PAGE_KEYS.last)) goToPage(pageCount - 1);
			else return;
		} else if (plays) {
			if (pressed(e, PLAY_KEYS.play) && !taken && mediaSrc !== undefined) playback.paused = !paused;
			else if (pressed(e, PLAY_KEYS.on) && !taken) playback.transport?.skip(5);
			else if (pressed(e, PLAY_KEYS.back) && !taken) playback.transport?.skip(-5);
			else if (pressed(e, PLAY_KEYS.mute) && !taken) bar?.toggleMute();
			else return;
		} else return;
		e.preventDefault();
	}

	// ── metadata: the declared fields of what is shown, collapsed so it does not take the synced views' height ──
	let showMeta = $state(false);
	/** The own row of what is shown, read while its details are open: a search's hit, a link and a document's list of its
	 *  pages carry no caption. A document opened as a whole has none of its own but for its pages. */
	const turned = $derived(page >= 0 && page !== hitPart);
	const asksOwn = $derived.by(() => {
		if (shownRow === null) return false;
		if (turned) return view.captionField !== null || view.metadataFields.length > 0;
		const captioned = view.captionField === null || view.caption(shownRow) !== null;
		return !captioned && (page >= 0 || shownRow[WHOLE_DOCUMENT] !== true);
	});
	const ownRead = $derived(showMeta && asksOwn && shownRow ? itemRow(view, shownRow) : null);
	/** Each keyed by its column, or by the player's word where the player says it: a writer may call a detail "Length". */
	const metaRows = $derived.by((): { key: string; label: string; value: string }[] => {
		// Until it has come, a page turned to would be described by the one opened.
		if (turned && ownRead !== null && !ownRead.current) return [];
		const h = shownRow && { ...shownRow, ...ownRead?.current?.rows.objects()[0] };
		if (!h) return [];
		const rows: { key: string; label: string; value: string }[] = [];
		const say = (label: string, value: string) => rows.push({ key: label, label, value });
		const caption = view.caption(h);
		// An item with no title is headed by its caption, which is said there.
		if (caption && caption !== title) say('Caption', caption);
		const t = view.time(h);
		if (t) say('Time', `${fmtTime(t.start)} → ${fmtTime(t.end)}`);
		const dur = view.duration(h);
		// One whose time runs from the start to the end says its length by it.
		if (dur != null && !(t?.start === 0 && fmtTime(t.end) === fmtTime(dur)))
			say('Length', fmtTime(dur));
		for (const { field, label, value } of view.metadata(h))
			rows.push({ key: fieldColumnKey(field), label, value });
		return rows;
	});

	/**
	 * Whenever `hit` changes, seek the element to the hit's start and play.
	 *
	 * `src` is owned by the `src={mediaSrc}` binding, never by this effect: when the next hit is in the SAME
	 * document the bound URL does not change, Svelte does not re-apply it, and an effect that had cleared the source
	 * would leave the element sourceless. The effect reads the hit's document and start, so it re-runs on a new
	 * document (the source changes, the metadata loads, the seek waits for it) and on a new part of the same, loaded
	 * document (the seek is immediate; `loadedmetadata` will not fire again).
	 *
	 * A new document's link is signed after its hit is open, and until then the element holds the last one's media, read
	 * and ready: what it can do says nothing of the hit unless the source it holds is the hit's (`holdsItem`).
	 */
	$effect(() => {
		mediaError = null;
		placed = false;
		if (!hit || !mediaEl) return;

		const el = mediaEl;
		// The first item this player opens goes on where a player before it left it; any other from its start.
		const item = untrack(() => opened);
		const taken = untrack(() => resume);
		resume = null;
		const from = taken !== null && taken.item === item ? taken : null;
		carried = from;
		const start = from?.time ?? view.time(hit)?.start ?? 0;
		let cancelled = false;
		// Once, at whichever of `loadedmetadata` and `canplay` comes first: a `canplay` after it would take the playhead
		// back from wherever the person has moved it since (measured in the browser suite under load, a press on the
		// strip undone by the `canplay` its own seek brought).
		let started = false;
		const holdsItem = () => {
			const src = untrack(() => mediaSrc);
			return src !== undefined && el.getAttribute('src') === src;
		};
		const toStart = () => {
			if (cancelled || started || !holdsItem()) return;
			started = true;
			try {
				seekThrough(el, start);
			} catch {
				// A browser may refuse a seek before the metadata is ready; the bound currentTime corrects it.
			}
			playback.paused = from !== null && !from.playing;
			placed = true;
			carried = null;
		};
		const codes: Record<number, string> = {
			1: 'MEDIA_ERR_ABORTED',
			2: 'MEDIA_ERR_NETWORK',
			3: 'MEDIA_ERR_DECODE',
			4: 'MEDIA_ERR_SRC_NOT_SUPPORTED',
		};
		const onError = () => {
			const err = el.error;
			void renewSource(el).then((renewed) => {
				if (!renewed) mediaError = err ? (codes[err.code] ?? 'unknown') : 'unknown';
			});
		};

		// Taking an element's source away leaves its media in it, playing: another document's is let go of here.
		if (!el.hasAttribute('src') && el.readyState > 0) {
			untrack(() => playback.begin());
			el.load();
		}
		const offs = [
			on(el, 'loadedmetadata', toStart),
			on(el, 'canplay', toStart),
			on(el, 'error', onError),
		];
		if (el.readyState >= 1 /* HAVE_METADATA */) toStart();

		// No pause on the way out: another part of the same document plays on from its own start, another document's
		// is let go of above, and a closed viewer takes the element with it.
		return () => {
			cancelled = true;
			for (const off of offs) off();
		};
	});

	// Where the player is in the item, kept for a player mounted after this one (`playhead`).
	$effect(() => {
		const item = opened;
		const time = currentTime;
		const playing = !paused;
		if (item === '' || !placed) return;
		playhead = { item, time, playing };
	});
</script>

<svelte:document onfullscreenchange={onFullscreenChange} />

{#snippet fullscreenButton()}
	<Button
		variant="ghost"
		size="icon-sm"
		onclick={toggleFullscreen}
		title={isFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
		aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
	>
		{#if isFullscreen}<Minimize2 class="size-4" />{:else}<Maximize2 class="size-4" />{/if}
	</Button>
{/snippet}

{#snippet waiting(what: string)}
	<!-- Once a second has gone by: a quick load has nothing to say. -->
	<div class="late absolute top-2 left-2 z-10">
		<Spinner
			showLabel
			size="sm"
			label="Loading the {what}…"
			class="over-canvas gap-1 px-2 py-1 text-xs"
		/>
	</div>
{/snippet}

{#snippet saidOf({ key, row }: LabelUnder)}
	{@const at = labelAt(shownLabels.drawn, { table: key, row })}
	{#if at}<LabelFacts drawn={at.drawn} label={at.label} />{/if}
{/snippet}

{#snippet failure(what: string, detail: string, status = 0)}
	<div class="flex h-full min-h-0 items-center justify-center overflow-auto">
		<LoadFailure {what} {detail} {status} onretry={retryAll} />
	</div>
{/snippet}

{#if !hit}
	<Empty.Root size="sm" class="h-full">
		<Empty.Header>
			<Empty.Media variant="icon"><MousePointerClick /></Empty.Media>
			<Empty.Title>Nothing selected</Empty.Title>
			<Empty.Description>{idle}</Empty.Description>
		</Empty.Header>
	</Empty.Root>
{:else if missing && !missing.part}
	<NoSuchItem {...missing} />
{:else}
	<!-- One element holds the whole viewer, so it is the one that goes fullscreen and the one whose keys are the
	     viewer's. Focusable by script and pointer only (tabindex -1): its controls are the tab stops. In a panel too
	     short for all of it, it scrolls rather than cutting off what is below. -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<div
		bind:this={root}
		class="bg-card text-card-foreground flex h-full min-h-0 flex-col overflow-y-auto outline-none"
		style:container="player-viewer / size"
		role="group"
		aria-label={`Viewer: ${title}`}
		tabindex="-1"
		data-testid="viewer"
		{onkeydown}
	>
		<!-- One line: the title, and where in it the reader is, so the picture keeps the height. -->
		<header class="flex shrink-0 items-center gap-2 py-0.5 pr-1 pl-3" {@attach fit && fitRow(fit)}>
			<!-- Too narrow for all of it: the button's word goes, then the title is cut, then the place in the item goes, and
			     the title is cut shorter still. No button leaves the panel. -->
			<FitItem id="player-title" steps="truncate:3:72,truncate:5:24">
				<h2
					class="min-w-0 truncate text-sm leading-5 font-medium"
					{title}
					data-testid="viewer-title"
				>
					{title}
				</h2>
			</FitItem>
			{#if pagesFailure !== null}
				<FitItem id="player-pages-failure" steps="truncate:4:24">
					<p
						class="text-destructive min-w-0 truncate text-xs leading-4"
						role="alert"
						title={failureText(pagesFailure)}
					>
						The pages could not be listed
					</p>
				</FitItem>
			{:else if position}
				<FitItem id="player-position" steps="hide:4">
					<p
						class="text-muted-foreground text-xs leading-4 whitespace-nowrap tabular-nums"
						data-testid="viewer-position"
					>
						{position}
					</p>
				</FitItem>
			{/if}
			{#if slowTime(loadMs) !== null}
				<FitItem id="player-slow" steps="hide:2"><SlowLoad ms={loadMs} /></FitItem>
			{/if}
			<span class="-ml-2 flex-1"></span>
			{#if pagesFailure !== null && !refusesRequest(statusOf(pagesFailure) ?? 0)}
				<Button
					variant="ghost"
					size="xs"
					title="List the pages again"
					onclick={() => void chunksRead?.refresh()}>Try again</Button
				>
			{/if}
			{#if pageCount > 1}
				<nav class="flex shrink-0 items-center" aria-label="Pages">
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Previous page"
						title="Previous page (←)"
						disabled={page <= 0}
						onclick={() => goToPage(page - 1)}
					>
						<ChevronLeft class="size-4" />
					</Button>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Next page"
						title="Next page (→)"
						disabled={page >= pageCount - 1}
						onclick={() => goToPage(page + 1)}
					>
						<ChevronRight class="size-4" />
					</Button>
				</nav>
			{/if}
			<FitItem id="player-labels" steps="icon:1">
				<LabelsMenu
					dataset={view.id}
					off={labelsOff}
					within={isFullscreen ? (root ?? undefined) : undefined}
				/>
			</FitItem>
			{@render fullscreenButton()}
		</header>

		<!-- The media, the synced views, the strip and the transport: one column in a tall panel (the views under the
		     transport), and in a short, wide one the views in a column of their own beside the rest (`.body` below), so the
		     transcript and the speakers keep a height of their own wherever the dock puts the player. The media's element
		     comes from the dataset's OWN declaration (a page-image dataset never gets a <video>), and it fills the height
		     the header, the transport and the synced views leave. -->
		<div class={['body', synced && 'beside', synced && folded && 'folded']}>
			{#if gone}
				<div class="media min-h-40 flex-1">
					<VersionGoneNote />
				</div>
			{:else if missing}
				<div class="media min-h-40 flex-1"><NoSuchItem {...missing} /></div>
			{:else if linkFailure !== null && (chunksRead?.loading || itemRead?.loading)}
				<!-- Whether there is such an item at all is still being read. -->
				<div class="media relative min-h-40 flex-1">
					{@render waiting(mediaKind === 'image' ? 'page' : noun)}
				</div>
			{:else if linkFailure !== null}
				<div class="media min-h-40 flex-1">
					{@render failure("This item's media could not be loaded.", linkFailure)}
				</div>
			{:else if mediaKind === 'image'}
				<div
					bind:this={pictureEl}
					class="media bg-muted/40 relative min-h-48 flex-1"
					data-testid="viewer-media"
				>
					{#if pictureFailure !== null}
						{@render failure("This item's media could not be loaded.", pictureFailure)}
					{:else}
						{#if frame?.url}
							<LabelledImage
								src={frame.url}
								label={pictureLabel}
								keyboard
								fitPadding={12}
								refusalNote="Pages are drawn with WebGPU. The metadata and the search work without it."
								bind:loading={undrawn}
								labels={onPicture.labels}
								said={saidOf}
								onerror={onStageError}
							/>
						{/if}
						{#if !frame?.url || undrawn}{@render waiting('page')}{/if}
					{/if}
				</div>
			{:else if plays}
				{#if mediaKind === 'video'}
					<div
						class={[
							'media bg-muted relative min-h-40',
							isFullscreen || shown === null ? 'flex-1' : 'flex-[3]',
						]}
						data-testid="viewer-media"
					>
						<!-- The frames are drawn by the shared image stage, as the labeling canvas draws them, so the picture
					     zooms and pans like a page; the element itself is hidden. -->
						<video
							{@attach playback.follow}
							preload="auto"
							crossorigin="anonymous"
							src={mediaSrc}
							class="hidden"
							onseeked={() => videoStage?.image.showVideoFrame()}
						>
							<track kind="captions" />
						</video>
						{#if mediaEl instanceof HTMLVideoElement}
							<!-- Remounted per source: another video's frame size is another sprite. -->
							{#key mediaSrc}
								<LabelledImage
									video={mediaEl}
									label={title}
									keyboard
									fitPadding={4}
									reserveControls={false}
									refusalNote="The video's frames are drawn with WebGPU. Its sound and transcript work without it."
									bind:loading={undrawn}
									onready={onVideoStage}
									labels={onPicture.labels}
									said={saidOf}
									onerror={onStageError}
								/>
							{/key}
						{/if}
						{#if (mediaSrc === undefined || undrawn) && mediaError === null}{@render waiting(
								'video',
							)}{/if}
						{#if isFullscreen && shown === 'transcript'}
							<div
								class="bg-card/85 text-card-foreground absolute inset-x-0 bottom-4 mx-auto w-[min(92%,60rem)] rounded-xl px-6 py-3 shadow-lg backdrop-blur"
							>
								<TranscriptView {lines} {currentTime} onseek={seekTo} {terms} variant="caption" />
							</div>
						{/if}
					</div>
				{:else}
					<!-- Audio has nothing to look at: the element is the transport's, and the transcript takes the height. -->
					<audio {@attach playback.follow} preload="metadata" src={mediaSrc} class="hidden"></audio>
					{#if shown === null && viewsFailure === null}
						<div
							class="media bg-muted/40 text-muted-foreground relative flex min-h-24 flex-1 items-center justify-center"
							data-testid="viewer-media"
						>
							{#if mediaSrc === undefined}{@render waiting(noun)}{/if}
							<AudioLines class="size-10 opacity-50" aria-hidden="true" />
						</div>
					{/if}
				{/if}
			{:else if itemText || shownLabels.drawn.some((one) => one.document !== null)}
				<ItemText text={itemText} {title} drawn={shownLabels.drawn} {lit} />
			{:else}
				<!-- The dataset declares no media for its items (`itemsHaveMedia`): nothing to play, said once. -->
				<Empty.Root size="sm" class="media flex-1">
					<Empty.Header>
						<Empty.Media variant="icon"><FileText /></Empty.Media>
						<Empty.Title>No media</Empty.Title>
						<Empty.Description>
							This item has no picture, sound or text to show. Row shows each of its values.
						</Empty.Description>
					</Empty.Header>
				</Empty.Root>
			{/if}

			{#if plays && linkFailure === null && !gone}
				{#if mediaError}
					<div class="media-error shrink-0">
						{@render failure("This item's media could not be played.", mediaError)}
					</div>
				{/if}
				<div class="strip-row shrink-0 px-2 pt-1">
					<TimeStrip
						bind:this={strip}
						{duration}
						{currentTime}
						bind:view={stripView}
						base={stripBase}
						selected={currentSegment >= 0 ? [currentSegment] : []}
						waveform={wave}
						waveNote={notes.wave}
						waveHeight={mediaKind === 'audio' ? 72 : 28}
						spectrogram={mediaKind === 'audio' ? spectrogram : null}
						spectrogramNote={notes.spectrogram}
						spectrogramHeight={mediaKind === 'audio' ? spectrogramChoice.height : 0}
						choice={spectrogramChoice}
						{readTile}
						bind:tilesNote
						rows={stripRows}
						playing={!paused}
						clock={() => mediaEl?.currentTime ?? 0}
						ticker={mediaEl instanceof HTMLVideoElement ? presentedFrames(mediaEl) : undefined}
						onseek={seek}
						label={`Time line of the ${noun}`}
						onhover={shownLabels.on
							? (hit, at) => (stripHover = hit ? { hit, ...at } : null)
							: undefined}
					>
						{#snippet overlay({ view: v, width, top })}
							{#each regionNames as { drawn, rowOf } (drawn.publish.table)}
								{#each namedRegions(drawn.regions, v, width, (i) => drawn.rows[i]?.label ?? '') as named (named.index)}
									<span
										class="text-foreground pointer-events-none absolute truncate px-1 text-xs leading-5"
										style:left={`${named.left}px`}
										style:width={`${named.width}px`}
										style:top={`${top(rowOf(named.index)) + 1}px`}
										data-testid="region-label">{named.label}</span
									>
								{/each}
							{/each}
							{#if stripHover && stripLabel}
								<!-- Over the film's frame, or over a recording's transcript: never over the strip itself. -->
								{@const above = mediaKind === 'video'}
								<div
									class="pointer-events-none absolute left-0 z-20"
									style:top={above ? `${-CARD_ROOM}px` : '100%'}
									style:width={`${width}px`}
								>
									<PointerCard
										x={stripHover.x}
										y={above ? CARD_ROOM : 0}
										within={{ width, height: CARD_ROOM }}
										data-testid="label-card"
									>
										<div class="p-2.5">
											<LabelFacts drawn={stripLabel.drawn} label={stripLabel.label} />
										</div>
									</PointerCard>
								</div>
							{/if}
						{/snippet}
					</TimeStrip>
					<StripNotes
						waveform={wave}
						spectrogram={mediaKind === 'audio' ? spectrogram : null}
						{tilesNote}
						whose="the viewer's"
						class="px-1 pb-1"
					/>
				</div>
				<div class="transport-row shrink-0">
					<MediaTransport
						bind:this={bar}
						{currentTime}
						bind:paused={playback.paused}
						bind:volume={playback.volume}
						bind:muted={playback.muted}
						bind:playbackRate={playback.playbackRate}
						{duration}
						ready={mediaSrc !== undefined}
						{noun}
						onseek={seek}
						onskip={(seconds) => playback.transport?.skip(seconds)}
						compact={mediaKind === 'video'}
					/>
				</div>
			{/if}

			{#if synced && !gone}
				<section
					class={[
						'views border-border flex flex-col',
						folded ? 'shrink-0' : ['min-h-32', mediaKind === 'video' ? 'flex-[2]' : 'flex-1'],
					]}
					aria-label="Synced views"
					data-folded={folded}
				>
					{#snippet pick(which: 'transcript' | 'speakers', label: string)}
						{@const lost = panes.lost[which]}
						{#if panes[which] || lost !== null}
							<GatedAction allowed={lost === null} action={label} reason={lost ?? ''}>
								<Button
									variant={shown === which ? 'secondary' : 'ghost'}
									size="xs"
									aria-pressed={shown === which}
									data-testid="tab-{which}"
									onclick={() => (tab = which)}>{label}</Button
								>
							</GatedAction>
						{/if}
					{/snippet}
					{#snippet foldButton()}
						<Button
							variant="ghost"
							size="icon-xs"
							class="aria-expanded:bg-transparent aria-expanded:hover:bg-muted"
							aria-label={folded ? 'Show the synced views' : 'Fold the synced views away'}
							aria-expanded={!folded}
							title={folded
								? 'Show the transcript and speakers'
								: 'Fold them away: the picture takes their room'}
							data-testid="views-fold"
							onclick={toggleFolded}
						>
							{#if folded}<PanelRightOpen class="size-3.5" />{:else}<PanelRightClose
									class="size-3.5"
								/>{/if}
						</Button>
					{/snippet}
					{#if folded}
						<div class="flex shrink-0 items-start p-1">{@render foldButton()}</div>
					{:else}
						<div class="flex shrink-0 items-center gap-1 px-2 pt-1" data-testid="viewer-bridge-bar">
							{@render pick('transcript', 'Transcript')}
							{@render pick('speakers', 'Speakers')}
							<span class="flex-1"></span>
							{@render foldButton()}
						</div>
					{/if}
					{#if folded}
						<!-- Folded: the views keep their place in the layout, and only their control shows. -->
					{:else if viewsFailure !== null && linkFailure === null}
						{@render failure(viewsFailure.what, viewsFailure.detail, viewsFailure.status)}
					{:else if shown === 'speakers'}
						<div class="flex min-h-0 flex-1 flex-col" data-testid="viewer-sync-body">
							{#if diarTurns.length > 0}
								<div class="shrink-0 px-1.5">
									<DiarizationTimeline
										turns={diarTurns}
										{currentTime}
										{duration}
										segmentStart={segmentSpan?.start}
										segmentEnd={segmentSpan?.end}
										onSeek={seekTo}
										{noun}
									/>
								</div>
								<TranscriptView {lines} {currentTime} onseek={seekTo} {terms} class="flex-1" />
							{:else}
								<p class="text-muted-foreground p-3 text-xs">No speaker turns for this {noun}.</p>
							{/if}
						</div>
					{:else if shown === 'transcript'}
						<TranscriptView
							{lines}
							{currentTime}
							onseek={seekTo}
							{terms}
							empty={chunksRead?.current
								? `No transcript for this ${noun}.`
								: 'Reading the transcript…'}
							class="flex-1"
						/>
					{/if}
				</section>
			{/if}
		</div>

		<LabelList
			shown={shownLabels}
			media={mediaKind === 'none' ? 'text' : mediaKind}
			bind:open={labelsOpen}
			onpoint={light}
			onseek={seekLabel}
		/>
		{#if (metaRows.length || asksOwn) && !isFullscreen}
			<Collapsible.Root bind:open={showMeta} class="meta shrink-0 text-xs">
				<Collapsible.Trigger
					class="text-muted-foreground hover:bg-muted/60 focus-visible:ring-ring/50 flex w-full items-center gap-1.5 px-3 py-1.5 transition-colors outline-none focus-visible:ring-3 focus-visible:ring-inset"
				>
					<ChevronRight
						class={['size-3.5 transition-transform', showMeta && 'rotate-90']}
						aria-hidden="true"
					/>
					Details
				</Collapsible.Trigger>
				<Collapsible.Content>
					{#if ownRead && !ownRead.current}
						<p class="text-muted-foreground px-3 pt-1 pb-2">
							{ownRead.error ? 'These details could not be read.' : 'Reading the details…'}
						</p>
					{:else if metaRows.length === 0}
						<p class="text-muted-foreground px-3 pt-1 pb-2">It has none.</p>
					{/if}
					<dl
						class="grid max-h-40 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 overflow-y-auto px-3 pt-1 pb-2"
					>
						{#each metaRows as { key, label, value } (key)}
							<dt class="text-muted-foreground">{label}</dt>
							<dd class="text-foreground truncate font-medium" title={value}>{value}</dd>
						{/each}
					</dl>
				</Collapsible.Content>
			</Collapsible.Root>
		{/if}
	</div>
{/if}

<style>
	.late {
		animation: late 1ms 1s backwards;
	}
	@keyframes late {
		from {
			opacity: 0;
		}
	}
	/* The body's parts are in reading order: the media, the strip and the transport, then the synced views. In a tall
	   panel the body is no box of its own and they sit down the viewer's column in that order. */
	.body {
		display: contents;
	}
	/* In a short or a wide panel (the dock's default gives the player most of the right-hand column) one column cannot
	   hold the picture, the strip, the transport and the synced views at once without drawing the picture small: the
	   views take a narrow column of their own, the panel's whole height under the header, and the picture, the strip
	   and the transport share the rest, in the same order. Folded, the views' column is only their control. A body with
	   no synced views (a page, a video full screen) stays one column. */
	@container player-viewer (min-width: 40rem) and ((max-height: 36rem) or (min-aspect-ratio: 4/3)) {
		.body.beside {
			display: grid;
			flex: 1 1 0;
			min-height: 10rem;
			grid-template-columns: minmax(0, 1fr) minmax(13rem, 18rem);
			grid-template-rows: minmax(0, 1fr) auto auto auto;
			grid-template-areas: 'media views' 'error views' 'strip views' 'transport views';
		}
		.beside > .media {
			grid-area: media;
			min-height: 0;
		}
		.beside > .media-error {
			grid-area: error;
		}
		.beside > .strip-row {
			grid-area: strip;
		}
		.beside > .transport-row {
			grid-area: transport;
		}
		.beside > .views {
			grid-area: views;
			min-height: 0;
			border-left-width: 1px;
		}
		.body.beside.folded {
			grid-template-columns: minmax(0, 1fr) auto;
		}
	}
</style>
