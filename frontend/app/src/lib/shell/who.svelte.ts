/**
 * Who the reader is to the workbench: the annotator's `GET /me`, the one source of identity of the navbar and the pages.
 *
 * The first page waits for it a second and a half and no longer, since most pages need the viewer alone: an annotator
 * that does not answer costs its own pages, never the whole app. It is state the pages read, not the layout's data, so
 * an answer that comes late is shown the moment it does, whatever navigation is under way.
 */
import type { ApiResult } from '#lib/api/client.ts';
import { fetchMe, type Me } from '#lib/api/me.api.ts';

const WAIT_MS = 1500;

class Who {
	/** The last answer: it stands while the annotator is asked again. */
	#answer = $state.raw<ApiResult<Me> | null>(null);
	/** The ask under way, which every load made meanwhile shares. */
	#asking = $state.raw<Promise<void> | null>(null);

	/** The reader; null while the annotator has not said, or could not (`failure`). */
	get me(): Me | null {
		return this.#answer?.ok ? this.#answer.data : null;
	}

	/** Why the annotator could not say who the reader is, until it is asked again. */
	get failure(): Extract<ApiResult<Me>, { ok: false }> | null {
		return this.#asking !== null || this.#answer === null || this.#answer.ok ? null : this.#answer;
	}

	/** Whether the annotator is asked and has not said yet who the reader is. */
	get awaited(): boolean {
		return this.me === null && this.#asking !== null;
	}

	/** Ask the annotator, waiting for its answer a second and a half at the most. */
	async ask(): Promise<void> {
		this.#asking ??= fetchMe().then((answer) => {
			// Who the reader is does not change while the page is open: a later ask that fails takes nothing back.
			if (answer.ok || !this.#answer?.ok) this.#answer = answer;
			this.#asking = null;
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			this.#asking,
			new Promise<void>((done) => (timer = setTimeout(done, WAIT_MS))),
		]);
		clearTimeout(timer);
	}
}

export const who = new Who();
