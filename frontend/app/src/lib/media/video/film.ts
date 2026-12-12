/**
 * A video file opened for the app's own decoder (`docs/design/renderer.md` §4, ADR 0045): read by mediabunny, a pure
 * TypeScript demuxer that runs as the page's own script under its content security policy (no WebAssembly, no worker
 * on this path, no code made at run time), by Range requests on the signed media link the viewer serves.
 *
 * - **The link is renewed before it lapses.** A signed link serves for minutes and a labeling session lasts longer:
 *   every request asks the page's media links for the one that serves now (`serving`), which signs a new one shortly
 *   before the held one lapses (`#lib/api/media-links.svelte.ts`), so a read after a long pause is not refused. A
 *   request refused all the same (401, 403, 410) is made again once on a fresh link (`renew`); the requests made
 *   meanwhile wait for the same one.
 * - **The gate** (`openFilm`): the file is decoded here only when the browser says it can decode it
 *   (`VideoDecoder.isConfigSupported` on the track's own configuration), its picture is not turned by its container
 *   (the frames are drawn as decoded), and the demuxer read its timeline without a word of doubt (mediabunny reports an
 *   edit list it applies only in part, among others, as a warning). Otherwise the answer is the reason, in an
 *   annotator's words, with mediabunny's own beside it, and the canvas keeps the `<video>` element's path for this file
 *   and says frames are approximate. Only MP4, QuickTime, WebM and Matroska files are read: the containers a video
 *   item is stored in.
 * - **Opened in time, one at a time.** A file that does not open within `OPEN_MS` is refused. mediabunny's words go to
 *   one logger for every file, so files are opened one after another, and what it says while one opens is that file's.
 * - **Its timeline is the element's.** mediabunny applies the MP4 edit list (its first edit, and an empty edit before
 *   it) to every timestamp, so a frame's time is where a media element plays it: measured in the suite's Chromium on
 *   the test films (`e2e/films`), see `temporal.spec.ts`.
 */
import {
	EncodedPacketSink,
	Input,
	Logging,
	LogLevel,
	MATROSKA,
	MP4,
	QTFF,
	UrlSource,
	WEBM,
	type EncodedPacket,
	type InputVideoTrack,
} from 'mediabunny';

/** How long a file may take to open (its header read, its first keyframe found) before it is refused. */
const OPEN_MS = 30_000;

/** A signed link to the file, and how to get one that serves. */
export interface LinkHolder {
	/** The link that serves now: the one held, or one signed anew when the held one is about to lapse; null when none
	 *  can be signed. */
	serving(): Promise<string | null>;
	/** A link signed now, for one the server refused; null when none can be signed. */
	renew(): Promise<string | null>;
}

/** What mediabunny says while a file opens: its warnings and errors, in its own words. */
let said: string[] | null = null;
let listening = false;
/** The opening in hand: the next waits for it. */
let opening: Promise<unknown> = Promise.resolve();

/** An error, or anything thrown, in the words it carries: what a failure of the film says after its own. */
export const errorText = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** mediabunny's words go to the film that is being opened, not to the console: a warning here is a reason not to trust
 *  the file's timeline (`openFilm`), which the canvas says in its own words. Said while no file opens, they are
 *  dropped: a read's failure reaches its caller as an error. */
function listen(): void {
	if (listening) return;
	listening = true;
	Logging.level = LogLevel.Silent;
	const note = (args: unknown[]): void => {
		said?.push(args.map(errorText).join(' '));
	};
	Logging.on('warn', note);
	Logging.on('error', note);
}

/** What mediabunny's warnings mean for an annotator: why the frames' times are not to be trusted. */
function doubt(notes: readonly string[]): string {
	if (notes.some((note) => /edit list/i.test(note)))
		return 'its timeline has more than one edit, which the frame reader does not follow';
	return 'the frame reader could not read its timeline with certainty';
}

/** A response that says the link no longer serves. */
const refused = (status: number): boolean => status === 401 || status === 403 || status === 410;

/** `fetch` for the demuxer: every request goes to the link that serves now, and a refused one once more to a fresh
 *  one. */
function renewingFetch(link: LinkHolder): typeof fetch {
	let renewing: Promise<string | null> | null = null;
	let last: string | null = null;
	const fresh = (): Promise<string | null> => {
		renewing ??= link.renew().finally(() => (renewing = null));
		return renewing;
	};
	return async (_input, init) => {
		const url = (await link.serving()) ?? last;
		if (url === null) throw new Error('no link to the file could be signed');
		last = url;
		const answer = await fetch(url, init);
		if (!refused(answer.status)) return answer;
		const next = await fresh();
		if (next === null || next === url) return answer;
		last = next;
		void answer.body?.cancel().catch(() => {});
		return fetch(next, init);
	};
}

/** A film the app decodes itself. */
export interface Film {
	readonly input: Input;
	readonly track: InputVideoTrack;
	readonly sink: EncodedPacketSink;
	readonly config: VideoDecoderConfig;
	/** Units of the track's time a second: every packet's time and length is a whole number of them. */
	readonly resolution: number;
	/** The size its frames are shown at. */
	readonly width: number;
	readonly height: number;
	/** The file's first keyframe, in decode order. */
	readonly first: EncodedPacket;
	/** Whether it holds a sound track (the clock is then the element playing it). */
	readonly sound: boolean;
	/** The time, in seconds on the element's timeline, of the sound's first sample (null with no sound). */
	readonly soundStart: number | null;
	/** What mediabunny said while reading it, word for word. */
	readonly notes: readonly string[];
	dispose(): void;
}

/** A file the app decodes, or why not: `reason` in an annotator's words, `detail` in the library's or the browser's,
 *  and whether the browser has no decoder for its picture at all (`undecodable`). */
export type Opened =
	| { ok: true; film: Film }
	| { ok: false; reason: string; detail: string | null; undecodable: boolean };

/** Open the file `link` serves, and say whether the app decodes it. */
export function openFilm(link: LinkHolder): Promise<Opened> {
	const turn = opening.then(() => open(link));
	opening = turn.catch(() => null);
	return turn;
}

async function open(link: LinkHolder): Promise<Opened> {
	listen();
	const notes: string[] = [];
	said = notes;
	const first = await link.serving();
	if (first === null) {
		said = null;
		return {
			ok: false,
			reason: 'no link to the file could be signed',
			detail: null,
			undecodable: false,
		};
	}
	const input = new Input({
		formats: [MP4, QTFF, WEBM, MATROSKA],
		source: new UrlSource(first, {
			fetchFn: renewingFetch(link),
			// A failed request is not tried again on its own: a refusal is renewed above, and anything else is the
			// file's failure, said once.
			getRetryDelay: () => null,
			// A read ahead that fails while nothing waits on it is not a failure of the film: the read that needs those
			// bytes asks again, and its failure reaches its caller.
			handleUnhandledError: () => {},
		}),
	});
	const refuse = (reason: string, detail: string | null = null, undecodable = false): Opened => {
		input.dispose();
		return { ok: false, reason, detail, undecodable };
	};
	let timer: ReturnType<typeof setTimeout> | null = null;
	const late = new Promise<Opened>((done) => {
		timer = setTimeout(
			() => done(refuse(`the file did not open within ${OPEN_MS / 1000} s`)),
			OPEN_MS,
		);
	});
	try {
		return await Promise.race([read(input, notes, refuse), late]);
	} finally {
		if (timer !== null) clearTimeout(timer);
		said = null;
	}
}

async function read(
	input: Input,
	notes: readonly string[],
	refuse: (reason: string, detail?: string | null, undecodable?: boolean) => Opened,
): Promise<Opened> {
	try {
		const track = await input.getPrimaryVideoTrack();
		if (!track) return refuse('the file holds no video track the demuxer reads');
		const codec = await track.getCodec();
		const read = await track.getDecoderConfig();
		if (codec === null || read === null)
			return refuse('the demuxer does not know how this video is encoded');
		// Each frame given out as soon as it can be: the feed's room (`decoder.ts`'s `#satisfied`) counts the frames on
		// their way out, and only the flush at the file's end brings out every frame the decoder holds at once, which the
		// ring must then take. Without it Chromium 159's software H.264 decoder held 8 frames back (its threads' frames
		// besides the reordering), more than a ring of 8 keeps after its playhead (5): the file's last frame came out at
		// the flush with no room, and was decoded again from its keyframe.
		const config: VideoDecoderConfig = { ...read, optimizeForLatency: true };
		if (typeof VideoDecoder === 'undefined') return refuse('this browser has no video decoder');
		const support = await VideoDecoder.isConfigSupported(config);
		if (support.supported !== true)
			return refuse(`this browser cannot decode ${config.codec}`, null, true);
		const rotation = await track.getRotation();
		if (rotation !== 0)
			return refuse(
				`its picture is turned ${rotation}° by its file, which the frame reader does not turn`,
			);
		const sink = new EncodedPacketSink(track);
		const first = await sink.getFirstKeyPacket({ metadataOnly: true });
		if (!first) return refuse('the video holds no keyframe');
		const resolution = await track.getTimeResolution();
		const audio = await input.getPrimaryAudioTrack();
		const soundStart = audio ? await audio.getFirstTimestamp() : null;
		const width = await track.getDisplayWidth();
		const height = await track.getDisplayHeight();
		if (notes.length > 0) return refuse(doubt(notes), notes.join(' '));
		return {
			ok: true,
			film: {
				input,
				track,
				sink,
				config,
				resolution,
				width,
				height,
				first,
				sound: audio !== null,
				soundStart,
				notes: [...notes],
				dispose: () => input.dispose(),
			},
		};
	} catch (error) {
		return refuse('the file could not be read', errorText(error));
	}
}
