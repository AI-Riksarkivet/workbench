/**
 * When points that arrived are shown. Each showing reads every point held again, so of a map read whole they are shown
 * together, at most once every `every` ms while more are on their way; the last of them are shown at once, since nothing
 * is left to wait for. Of a map drawn from its sample, which holds few, each is shown in a task of its own
 * (`oneATime`), so that no showing grows past one chunk's work.
 */
export class Arrivals {
	readonly #show: (ranges: [number, number][], last: boolean) => void;
	readonly #every: number;
	readonly #oneATime: boolean;
	#ranges: [number, number][] = [];
	#task: ReturnType<typeof setTimeout> | null = null;
	#shownAt = Number.NEGATIVE_INFINITY;

	constructor(
		/** Shows what arrived; `last` where none is waiting behind it. */
		show: (ranges: [number, number][], last: boolean) => void,
		{ every, oneATime }: { every: number; oneATime: boolean },
	) {
		this.#show = show;
		this.#every = every;
		this.#oneATime = oneATime;
	}

	/** The points `range` arrived; `more` says whether others are still to come. */
	add(range: [number, number], more: boolean): void {
		this.#ranges.push(range);
		if (this.#oneATime || !more) this.#next(0);
		else if (this.#task === null) this.#next(this.#shownAt + this.#every - performance.now());
	}

	stop(): void {
		if (this.#task !== null) clearTimeout(this.#task);
		this.#task = null;
		this.#ranges = [];
	}

	/** Show in `ms`: a task and not an animation frame, which waits on the one before it, and the map's first took 1 to
	 *  2.6 s on SwiftShader under load (measured 2026-12-06), so points in hand waited on it. */
	#next(ms: number): void {
		if (this.#task !== null) clearTimeout(this.#task);
		this.#task = setTimeout(
			() => {
				this.#task = null;
				const ranges = this.#ranges.splice(0, this.#oneATime ? 1 : this.#ranges.length);
				this.#shownAt = performance.now();
				this.#show(ranges, this.#ranges.length === 0);
				if (this.#ranges.length > 0) this.#next(0);
			},
			Math.max(0, ms),
		);
	}
}
