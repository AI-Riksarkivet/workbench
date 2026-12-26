import { afterEach, expect, test, vi } from 'vitest';
import { httpAtlas } from './http-atlas.ts';

afterEach(() => vi.useRealTimers());

const busy = (headers: Record<string, string> = {}) =>
	Response.json({ detail: 'Counting for others.' }, { status: 503, headers });

/** An atlas whose doors give `answers` in turn. */
function atlasOf(...answers: Response[]) {
	const fetcher = vi.fn(() => Promise.resolve(answers.shift()!));
	return {
		fetcher,
		read: httpAtlas('/atlas/', { identity: ['id'], clustered: false, channels: [] }, fetcher).read,
	};
}

test('a busy door is asked again when it says, and no sooner', async () => {
	vi.useFakeTimers();
	const { fetcher, read } = atlasOf(busy({ 'retry-after': '2' }), Response.json({ read: 7 }));
	const answer = read('length', null, new AbortController().signal);
	await vi.advanceTimersByTimeAsync(1999);
	expect(fetcher).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(await answer).toEqual({ read: 7 });
});

test('one that names no time is said in its own words, and a read given up while it waits asks no more', async () => {
	const silent = atlasOf(busy());
	await expect(silent.read('length', null, new AbortController().signal)).rejects.toThrow(
		'Counting for others.',
	);
	const { fetcher, read } = atlasOf(busy({ 'retry-after': '20' }));
	const gone = new AbortController();
	const answer = read('length', null, gone.signal);
	await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
	gone.abort(new Error('another selection'));
	await expect(answer).rejects.toThrow('another selection');
	expect(fetcher).toHaveBeenCalledTimes(1);
});
