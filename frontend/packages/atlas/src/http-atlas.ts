/**
 * An atlas read over HTTP from doors that answer what `lance_atlas` writes, as `examples/atlas/app.py` does: the points
 * as a map's {@link PointSource} and a column's spread as the statistics' {@link ReadDistribution}. Under `base`:
 *
 *   GET  points                                    the manifest
 *   GET  points/{chunk}?fragment&start&end         one chunk
 *   GET  sample?version                            the sample, of a table past what a page reads whole
 *   GET  distribution/{column}?version             how a column is spread over the table
 *   POST distribution/{column}?version             over selected rows: `{rowids, of, like}`
 *
 * An app whose doors are others, or whose requests carry a token, gives its own `fetch` or writes the two functions.
 */
import type { ChunkRef } from '@workbench/arrow/chunks';
import { store } from '@workbench/arrow/store';
import { atlasAssemblyOf, atlasManifestOf, isSampled, type PointShape } from './points.ts';
import type { PointSource } from './source.ts';
import type { Distribution, ReadDistribution } from './statistics.ts';

/** A door that refused, with its status: the map asks for the manifest again on a 404. */
class HttpError extends Error {
	constructor(
		readonly status: number,
		detail: string,
	) {
		super(detail);
		this.name = 'HttpError';
	}
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** How often a busy door is asked again, and the longest one wait for it is, ms. */
const TRIES = 4;
const MOST_WAIT = 30_000;

/** How long a busy door asks to be left alone, ms; null where it is not busy, or does not say. */
function busyFor(answer: Response): number | null {
	const said = answer.headers.get('retry-after')?.trim() ?? '';
	if (answer.status !== 503 || !/^\d+$/.test(said)) return null;
	return Math.min(MOST_WAIT, Number(said) * 1000);
}

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		// One given up already tells no listener.
		if (signal?.aborted) return reject(signal.reason);
		const stop = (): void => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', stop);
			resolve();
		}, ms);
		signal?.addEventListener('abort', stop, { once: true });
	});
}

async function ask(fetcher: Fetch, url: string, init: RequestInit = {}): Promise<Response> {
	for (let tries = 1; ; tries++) {
		const answer = await fetcher(url, init);
		if (answer.ok) return answer;
		const ms = busyFor(answer);
		if (ms !== null && tries < TRIES) {
			await answer.body?.cancel();
			await wait(ms, init.signal ?? undefined);
			continue;
		}
		const body: unknown = await answer.json().catch(() => null);
		const detail =
			typeof body === 'object' && body !== null && 'detail' in body && String(body.detail);
		throw new HttpError(answer.status, detail || `The server answered ${answer.status}.`);
	}
}

/** What {@link httpAtlas} reads, and how. */
export interface HttpAtlas {
	/** The points for a map's `source`. */
	source: PointSource;
	/** A column's spread for the statistics' `numbers.read`. */
	read: ReadDistribution;
}

/** The atlas the doors under `base` answer, its points named and told apart by `shape`. */
export function httpAtlas(
	base: string,
	shape: PointShape,
	fetcher: Fetch = (url, init) => fetch(url, init),
): HttpAtlas {
	const at = (path: string, query: Record<string, string | number> = {}): string => {
		const said = new URLSearchParams(
			Object.entries(query).map(([k, v]): [string, string] => [k, String(v)]),
		).toString();
		return `${base.replace(/\/$/, '')}/${path}${said ? `?${said}` : ''}`;
	};
	/** The table version the points shown were planned at, which a selection's row ids are of. */
	let version = '';
	let opened = 0;

	async function bytes(url: string, signal?: AbortSignal) {
		const answer = await ask(fetcher, url, signal ? { signal } : {});
		return {
			// A server that names no version is taken to have answered anew each time.
			version: answer.headers.get('etag') ?? `read ${++opened}`,
			body: new Uint8Array(await answer.arrayBuffer()),
		};
	}

	return {
		source: {
			name: at(''),
			open: async (signal) => {
				const url = at('points');
				const read = await bytes(url, signal);
				const manifest = store.admit('atlas-manifest', url, read.version, read.body);
				const planned = atlasManifestOf(manifest);
				version = planned.version ?? '';
				if (!isSampled(planned)) return atlasAssemblyOf(manifest, url, shape);
				const sampleUrl = at('sample', { version });
				const sample = await bytes(sampleUrl, signal);
				return atlasAssemblyOf(
					manifest,
					url,
					shape,
					store.admit('atlas-sample', sampleUrl, sample.version, sample.body),
				);
			},
			chunk: async ({ id, fragment, start, end }: ChunkRef, signal: AbortSignal) =>
				(await bytes(at(`points/${id}`, { fragment, start, end }), signal)).body,
		},
		read: async (column, selected, signal) => {
			const url = at(`distribution/${encodeURIComponent(column)}`, { version });
			const answer = await ask(
				fetcher,
				url,
				selected === null
					? { signal }
					: {
							method: 'POST',
							headers: { 'content-type': 'application/json' },
							body: JSON.stringify(selected),
							signal,
						},
			);
			return (await answer.json()) as Distribution;
		},
	};
}
