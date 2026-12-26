/**
 * The spectrogram tiles a strip has read, and the reads of those its view wants.
 *
 * A view wants the tiles of the level it draws and of every coarser level over its stretch (`spectrogram.ts`
 * `wanted`), finest first. They are read in the order that shows something soonest and spends the fewest decodes:
 *
 * 1. the coarse levels' (`coarseLevel` and above, cut from the build the viewer keeps, no decode), coarsest first;
 * 2. then the level drawn;
 * 3. then the levels between, only over a stretch the level drawn has not arrived for (they stand in for it while it is
 *    decoded).
 *
 * `READS` are read at a time. A tile finer than the coarse levels is a decode of its stretch, which takes one of
 * `derive`'s decode slots: at most one of them is read at a time, so one person zooming never holds both. A read the
 * view no longer wants is given up. What has arrived is kept, `TILE_LAYERS` tiles at most, the least recently wanted
 * given up first, so a device made after a loss is given them again without a read.
 *
 * A read refused for what it asked (a 4xx) or answered with something that is no tile (a 502) is not asked for again but by
 * the reader (`retry`). A
 * read that met a busy or unreachable service (a 503, no answer) is asked again once its wait has passed, while it is
 * still wanted: `RETRY_MS`, doubling with each failure to `RETRY_MAX_MS`. The last failure is said (`failure`) until a later
 * read succeeds; a tile cut short by a bound is said too (`cut`); and while a finer tile is decoded, that it is
 * (`readingFiner`).
 */
import type { Answer } from '../answer.ts';
import {
	tileKey,
	TILE_LAYERS,
	type SpectrogramCut,
	type SpectrogramTile,
	type TileKey,
} from './spectrogram.ts';

/** Reads at once, of which at most one is a decode. */
const READS = 2;
/** The first wait before a read that met a busy or unreachable service is asked again, and the longest. */
export const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;

export type ReadTile = (
	level: number,
	tile: number,
	signal: AbortSignal,
) => Promise<Answer<SpectrogramTile>>;

/** Whether a failed read is worth asking again: a busy or unreachable service (a 429 among them), never a refusal or
 *  a broken answer. */
const passing = (status: number): boolean =>
	status === 429 || (!(status >= 400 && status < 500) && status !== 502);

export class TileReads {
	readonly #read: ReadTile;
	readonly #arrived: () => void;
	readonly #coarseLevel: number;
	/** The waits before a retry, each of which reads again what is wanted then. */
	readonly #waits = new Set<ReturnType<typeof setTimeout>>();
	readonly #kept = new Map<string, SpectrogramTile>();
	readonly #reading = new Map<string, { abort: AbortController; decodes: boolean }>();
	/** Tiles not asked for again: for good (`at` Infinity), or until `at`. */
	readonly #failed = new Map<string, { at: number; tries: number }>();
	#want: readonly TileKey[] = [];
	/** What the last read that failed answered, until a later one succeeds; or null. */
	failure: string | null = null;
	/** The bound that cut a tile short, where one did. */
	cut: SpectrogramCut | null = null;
	/** How many tiles have arrived: a frame that names the count drawn last has no tile to upload. */
	arrivals = 0;

	/** Whether a tile finer than the coarse levels is being decoded now, of the level the view draws or of one between
	 *  that stands in for it: the view shows a coarser level meanwhile, for as long as the decode takes (seconds for a
	 *  level far below the coarse ones). Every read under way is wanted: one the view no longer wants is given up. */
	get readingFiner(): boolean {
		for (const reading of this.#reading.values()) if (reading.decodes) return true;
		return false;
	}

	/** Reads by `read` the tiles of a spectrogram whose coarse levels start at `coarseLevel`; `arrived` is called when a
	 *  read has ended. */
	constructor(read: ReadTile, arrived: () => void, coarseLevel: number) {
		this.#read = read;
		this.#arrived = arrived;
		this.#coarseLevel = coarseLevel;
	}

	/** The tile `key`, when it has arrived. */
	get(key: TileKey): SpectrogramTile | null {
		return this.#kept.get(tileKey(key)) ?? null;
	}

	/** How many tiles are kept. */
	get size(): number {
		return this.#kept.size;
	}

	/** The tiles a view wants now, finest first: the reads of others are given up, and those of these not read yet are
	 *  started, in their order (above). */
	want(keys: readonly TileKey[]): void {
		this.#want = keys;
		const names = new Set(keys.map(tileKey));
		for (const [name, reading] of this.#reading)
			if (!names.has(name)) {
				reading.abort.abort();
				this.#reading.delete(name);
			}
		for (const name of names) {
			const kept = this.#kept.get(name);
			if (kept) {
				this.#kept.delete(name);
				this.#kept.set(name, kept);
			}
		}
		this.#next();
	}

	/** Asks now for every tile that failed and is wanted still, whatever it failed on: the reader asked. */
	retry(): void {
		this.#failed.clear();
		for (const timer of this.#waits) clearTimeout(timer);
		this.#waits.clear();
		this.failure = null;
		this.#next();
		this.#arrived();
	}

	/** The wanted tiles in the order they are read. */
	#order(): TileKey[] {
		const keys = this.#want;
		const drawnLevel = keys[0]?.level;
		const coarse = keys.filter(({ level }) => level >= this.#coarseLevel).reverse();
		if (drawnLevel === undefined || drawnLevel >= this.#coarseLevel) return coarse;
		const drawn = keys.filter(({ level }) => level === drawnLevel);
		const between = keys.filter(
			({ level, tile }) =>
				level > drawnLevel &&
				level < this.#coarseLevel &&
				drawn.some(
					(key) => !this.#kept.has(tileKey(key)) && key.tile >> (level - drawnLevel) === tile,
				),
		);
		return [...coarse, ...drawn, ...between];
	}

	#next(): void {
		const now = Date.now();
		let decoding = [...this.#reading.values()].some(({ decodes }) => decodes);
		for (const key of this.#order()) {
			if (this.#reading.size >= READS) break;
			const decodes = key.level < this.#coarseLevel;
			if (decodes && decoding) continue;
			const name = tileKey(key);
			const failed = this.#failed.get(name);
			if (this.#kept.has(name) || this.#reading.has(name) || (failed && failed.at > now)) continue;
			const abort = new AbortController();
			this.#reading.set(name, { abort, decodes });
			decoding ||= decodes;
			// A read given up may reject with the abort (its body was being read): it is no longer wanted, and is let go.
			void this.#read(key.level, key.tile, abort.signal).then(
				(answer) => this.#settled(name, abort, answer),
				(error: unknown) =>
					this.#settled(name, abort, { ok: false, status: 0, detail: String(error) }),
			);
		}
	}

	#settled(name: string, abort: AbortController, answer: Answer<SpectrogramTile>): void {
		if (this.#reading.get(name)?.abort !== abort) return;
		this.#reading.delete(name);
		if (answer.ok) {
			this.#failed.delete(name);
			this.failure = null;
			this.cut ??= answer.data.cut;
			this.#keep(name, answer.data);
		} else {
			const tries = (this.#failed.get(name)?.tries ?? 0) + 1;
			const wait = Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (tries - 1));
			const again = passing(answer.status);
			this.#failed.set(name, { at: again ? Date.now() + wait : Infinity, tries });
			this.failure = answer.detail;
			if (again) {
				const timer = setTimeout(() => {
					this.#waits.delete(timer);
					this.#next();
				}, wait);
				this.#waits.add(timer);
			}
		}
		// The next reads first, so what `arrived` reads of the reads (`readingFiner`) is what is under way now.
		this.#next();
		this.#arrived();
	}

	#keep(name: string, tile: SpectrogramTile): void {
		this.#kept.set(name, tile);
		this.arrivals += 1;
		for (const old of this.#kept.keys()) {
			if (this.#kept.size <= TILE_LAYERS) break;
			this.#kept.delete(old);
		}
	}

	/** Every read given up and every tile let go: the strip draws another spectrogram, or none. */
	close(): void {
		for (const reading of this.#reading.values()) reading.abort.abort();
		this.#reading.clear();
		for (const timer of this.#waits) clearTimeout(timer);
		this.#waits.clear();
		this.#kept.clear();
		this.#want = [];
	}
}
