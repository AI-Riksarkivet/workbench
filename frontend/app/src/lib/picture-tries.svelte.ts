/**
 * A picture whose bytes did not come: loaded again by itself a few times, each wait longer than the last, before it is
 * given up. An `<img>` says only that it failed, never whether for good, and one asked while a pod was replaced comes the
 * next time; until it does its holder shows what stands in for it. The failure is the address's, so a renewed link (a new
 * `src`) is loaded at once.
 */
const WAITS_MS = [1_000, 4_000, 12_000];

export class PictureTries {
	#failed = $state<string | null>(null);
	#tries = 0;

	/** Whether the picture at `src` is worth drawing now: not while it is between two loads, nor once given up. */
	shows(src: string): boolean {
		return this.#failed !== src;
	}

	/** The picture at `src` failed to load; `onGivenUp` is called when it is not loaded again. */
	failed(src: string, onGivenUp?: () => void): void {
		this.#failed = src;
		const wait = WAITS_MS[this.#tries++];
		if (wait === undefined) onGivenUp?.();
		else
			setTimeout(() => {
				if (this.#failed === src) this.#failed = null;
			}, wait);
	}
}
