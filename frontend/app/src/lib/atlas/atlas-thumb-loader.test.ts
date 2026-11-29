/** The atlas's picture loader (#45): one state per picture, whatever the camera asks while it works. */
import { describe, expect, it } from 'vitest';
import type { MediaItem } from '#lib/api/media-links.svelte.ts';
import { ThumbLoader } from './atlas-thumb-loader.ts';
import { MAX_IN_FLIGHT } from './atlas-thumbs.ts';

const docOf = (item: MediaItem): string => ('doc_id' in item ? item.doc_id : '');
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

describe('the picture loader', () => {
	it('signs and downloads a picture once however often it is wanted, keeps to the cap, and aborts one no longer wanted', async () => {
		const signed: string[] = [];
		let release = (): void => {};
		const signing = new Promise<void>((done) => (release = done));
		const fetched: { url: string; signal: AbortSignal }[] = [];
		const loader = new ThumbLoader({
			sign: async (item: MediaItem) => {
				signed.push(docOf(item));
				await signing;
				return { url: `/link/${docOf(item)}`, lifetime: 300 };
			},
			// The picture of `held` is in a tile already.
			holds: (key) => key === 'held',
			loaded: () => {},
			failed: () => {},
			fetch: (url, init) => {
				fetched.push({ url, signal: init.signal! });
				return new Promise<Response>(() => {});
			},
		});
		const wants = ['held', ...Array.from({ length: 9 }, (_, i) => `d${i}`)].map((doc) => ({
			key: doc,
			item: { role: 'thumbnail' as const, doc_id: doc },
		}));

		loader.want(wants);
		// Wanted again while its signature is on the way.
		loader.want(wants);
		release();
		await settle();
		expect(signed).toEqual(wants.slice(1).map((w) => w.key));
		expect(fetched.map((f) => f.url)).toEqual(
			wants.slice(1, 1 + MAX_IN_FLIGHT).map((w) => `/link/${w.key}`),
		);

		// The camera rests where `d0` is no longer wanted: its download is aborted and its slot goes to the next.
		loader.want(wants.slice(2));
		await settle();
		expect(fetched[0]?.signal.aborted).toBe(true);
		expect(fetched.filter((f) => !f.signal.aborted)).toHaveLength(MAX_IN_FLIGHT);
		expect(new Set(fetched.map((f) => f.url)).size).toBe(fetched.length);
	});
});
