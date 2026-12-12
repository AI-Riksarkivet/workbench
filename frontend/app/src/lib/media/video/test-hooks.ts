/**
 * What the browser suite asks of a film on path A′, in a build for the suite or for development only: `hooks.client.ts`
 * installs the hooks, and a film's transport asks for its player's readings (`readings`) under the same build constant,
 * so a production build carries none of it.
 *
 * - `__workbenchFilms()`: each open film's state: the frame drawn, its decoder's counts, its ring's slots and bytes,
 *   the bytes of frames fed and the frames given out in each animation frame, the steps' times, and what the clock named at the last
 *   animation frame while playing.
 * - `__workbenchFilmCloseDecoder()`: every open film's decoder closed from outside, as the browser may close one on its
 *   own; the next frame wanted must make it again.
 * - `__workbenchRingBytes`, set before the app starts: the ring's byte budget, lowered to prove it is never passed.
 */
import { FEED_BYTES_PER_FRAME } from './feed.ts';
import { before, type Frame } from './frames.ts';
import type { FilmPlayer, FilmProbe } from './player.svelte.ts';

/** How many of the last frames drawn, and of the last animation frames' feeds, are kept. */
const KEPT = 2000;
/** How many of the last frames given out are remembered, to count one given out again: more than any test steps over,
 *  so a film played for hours holds a bounded set. */
const DECODED_KEPT = 20_000;

/** One film's readings, taken as its player tells them. */
class Readings implements FilmProbe {
	player: FilmPlayer | null = null;
	readonly stats = { restarts: 0, flushes: 0, maxQueue: 0, fed: 0, outputs: 0, made: 0 };
	/** The first frame's sizes and format, as the decoder gave it. */
	shape: string | null = null;
	readonly steps: { ms: number; inRing: boolean }[] = [];
	plays = 0;
	/** The frames skipped while playing: a frame the clock passed that was never drawn. */
	skipped = 0;
	/** The frames the clock named at an animation frame before they were decoded: due, and not drawn when due. */
	missed = 0;
	#missedSeq = -1;
	drawnPlaying = 0;
	/** The last frames drawn, by their time in the track's units, oldest first. */
	readonly drawnPts: number[] = [];
	/** At the last animation frame while playing: the clock's moment, and the frame it named (drawn when the ring held
	 *  it). */
	lastNamed: { seconds: number; seq: number; pts: number; drawn: boolean } | null = null;
	/** In each of the last animation frames the decoder was fed in: the bytes of frames fed (`FEED_BYTES_PER_FRAME`), and
	 *  the frames it gave out; and the most bytes fed in one. */
	readonly fedBytesPerFrame: number[] = [];
	readonly outputsPerFrame: number[] = [];
	maxFedBytesPerFrame = 0;
	#outputs = 0;
	/** The times of the last frames the decoder gave out (`DECODED_KEPT`, oldest first), and how many it gave out again
	 *  after giving them once. */
	readonly #decoded = new Set<number>();
	decodedAgain = 0;

	made(): void {
		this.stats.made += 1;
	}
	restarted(): void {
		this.stats.restarts += 1;
	}
	flushed(): void {
		this.stats.flushes += 1;
	}
	fed(queued: number): void {
		this.stats.fed += 1;
		this.stats.maxQueue = Math.max(this.stats.maxQueue, queued);
	}
	output(image: VideoFrame): void {
		this.stats.outputs += 1;
		this.#outputs += 1;
		if (this.#decoded.has(image.timestamp)) this.decodedAgain += 1;
		else {
			this.#decoded.add(image.timestamp);
			if (this.#decoded.size > DECODED_KEPT) {
				const oldest = this.#decoded.values().next();
				if (!oldest.done) this.#decoded.delete(oldest.value);
			}
		}
		this.shape ??= `coded ${image.codedWidth}×${image.codedHeight}, visible ${image.visibleRect?.width}×${image.visibleRect?.height}, display ${image.displayWidth}×${image.displayHeight}, ${image.format}`;
	}
	opened(player: FilmPlayer): void {
		this.player = player;
		open.add(this);
	}
	closed(): void {
		open.delete(this);
	}
	played(): void {
		this.plays += 1;
		this.lastNamed = null;
	}
	named(seconds: number, frame: Frame, held: boolean, onShown: boolean): void {
		this.lastNamed = { seconds, seq: frame.seq, pts: frame.pts, drawn: held || onShown };
		// Named at an animation frame and not decoded yet: the one way a frame due when the page draws is not drawn.
		if (!held && !onShown && this.#missedSeq !== frame.seq) {
			this.missed += 1;
			this.#missedSeq = frame.seq;
		}
	}
	drawn(frame: Frame, previous: Frame | null, playing: boolean): void {
		this.drawnPts.push(frame.pts);
		if (this.drawnPts.length > KEPT) this.drawnPts.splice(0, this.drawnPts.length - KEPT);
		if (!playing) return;
		this.drawnPlaying += 1;
		// Every frame the clock passed since the one shown before, and never drawn, is a skip.
		const index = this.player?.decoder.index;
		if (!index || !previous || !before(previous, frame)) return;
		let between = index.beside(previous, 1);
		while (between && between.seq !== frame.seq && before(between, frame)) {
			this.skipped += 1;
			between = index.beside(between, 1);
		}
	}
	stepped(ms: number, inRing: boolean): void {
		this.steps.push({ ms, inRing });
	}
	paced(bytes: number): void {
		this.maxFedBytesPerFrame = Math.max(this.maxFedBytesPerFrame, bytes);
		this.fedBytesPerFrame.push(bytes);
		this.outputsPerFrame.push(this.#outputs);
		this.#outputs = 0;
		if (this.fedBytesPerFrame.length > KEPT) this.fedBytesPerFrame.shift();
		if (this.outputsPerFrame.length > KEPT) this.outputsPerFrame.shift();
	}
}

const open = new Set<Readings>();
let ringBytes: number | null = null;

/** What a film's player is made with in this build: the suite's ring budget, where it set one, and a probe that takes
 *  its readings. */
export function readings(): { ringBytes?: number; probe: FilmProbe } {
	const probe = new Readings();
	return ringBytes === null ? { probe } : { ringBytes, probe };
}

function films() {
	return [...open].flatMap((r) => {
		const player = r.player;
		if (!player) return [];
		const { film, decoder } = player;
		const shown = player.shown;
		return [
			{
				resolution: film.resolution,
				width: film.width,
				height: film.height,
				sound: film.sound,
				soundStart: film.soundStart,
				notes: film.notes,
				shown: shown
					? {
							seq: shown.seq,
							pts: shown.pts,
							duration: shown.duration,
							seconds: player.secondsOf(shown),
						}
					: null,
				stats: { ...r.stats },
				decodedAgain: r.decodedAgain,
				queued: decoder.queued,
				error: decoder.error,
				shape: r.shape,
				ring: player.ringUse,
				feedBound: FEED_BYTES_PER_FRAME,
				maxFedBytesPerFrame: r.maxFedBytesPerFrame,
				fedBytesPerFrame: [...r.fedBytesPerFrame],
				outputsPerFrame: [...r.outputsPerFrame],
				current: player.current?.pts ?? null,
				steps: [...r.steps],
				skipped: r.skipped,
				missed: r.missed,
				drawnPlaying: r.drawnPlaying,
				drawn: [...r.drawnPts],
				named: r.lastNamed,
				clockSaid: player.moment,
				plays: r.plays,
				latency: player.latency,
				waiting: player.waiting,
				failure: player.failure,
			},
		];
	});
}

function closeDecoders(): number {
	let closed = 0;
	for (const r of open) {
		const decoder = r.player?.decoder.decoder;
		if (decoder && decoder.state !== 'closed') {
			decoder.close();
			closed += 1;
		}
	}
	return closed;
}

export function installTestHooks(): void {
	Object.assign(globalThis, {
		__workbenchFilms: films,
		__workbenchFilmCloseDecoder: closeDecoders,
	});
	const bytes = (globalThis as { __workbenchRingBytes?: unknown }).__workbenchRingBytes;
	if (typeof bytes === 'number' && bytes > 0) ringBytes = bytes;
}
