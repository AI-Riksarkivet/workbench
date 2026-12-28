/**
 * Who the reader is, as the app's first page waits for it: a second and a half, past which the page is shown without it
 * and read again once the answer is here. An annotator that does not answer costs its own pages, never the whole app.
 */
import type { ApiResult } from '#lib/api/client.ts';
import { fetchMe, type Me } from '#lib/api/me.api.ts';

/** What the layout is read again by, once an answer that came late is here. */
export const ME = 'workbench:me';

const WAIT_MS = 1500;

/** The ask under way, which every load made meanwhile shares. */
let asking: Promise<ApiResult<Me>> | null = null;

/** The answer that came after the page stopped waiting for it, kept until a page shows it. */
class Late {
	answer = $state.raw<ApiResult<Me> | null>(null);
}
export const late = new Late();

/** `GET /me`'s answer, or null where there is none yet: `late` holds it once there is. */
export async function whoIs(): Promise<ApiResult<Me> | null> {
	if (late.answer !== null) return late.answer;
	const first = asking === null;
	asking ??= fetchMe().finally(() => (asking = null));
	const ask = asking;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const waited = new Promise<null>((done) => (timer = setTimeout(() => done(null), WAIT_MS)));
	const answer = await Promise.race([ask, waited]);
	clearTimeout(timer);
	if (answer === null && first) void ask.then((came) => (late.answer = came));
	return answer;
}
