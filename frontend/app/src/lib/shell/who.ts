/**
 * Who the reader is, as the app's first page waits for it: a second and a half, past which the page is shown without it
 * and told when the answer comes. An annotator that does not answer costs its own pages, never the whole app.
 */
import type { ApiResult } from '#lib/api/client.ts';
import { fetchMe, type Me } from '#lib/api/me.api.ts';

const WAIT_MS = 1500;

/** The answer that came after the page stopped waiting for it, for the read `late` asks for. */
let kept: ApiResult<Me> | null = null;
/** The ask under way, which every load made meanwhile shares. */
let asking: Promise<ApiResult<Me>> | null = null;

/** `GET /me`'s answer, or that there is none yet; `late` is called once it is here after all. */
export async function whoIs(late: () => unknown): Promise<ApiResult<Me>> {
	if (kept !== null) {
		const answer = kept;
		kept = null;
		return answer;
	}
	const first = asking === null;
	asking ??= fetchMe().finally(() => (asking = null));
	const ask = asking;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const waited = new Promise<null>((done) => (timer = setTimeout(() => done(null), WAIT_MS)));
	const answer = await Promise.race([ask, waited]);
	clearTimeout(timer);
	if (answer !== null) return answer;
	if (first)
		void ask.then((came) => {
			kept = came;
			return late();
		});
	return { ok: false, status: 0, detail: 'the annotator has not answered yet' };
}
