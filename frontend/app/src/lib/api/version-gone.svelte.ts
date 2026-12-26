/**
 * A read of the open dataset's page refused because a table no longer holds the version the page reads it at: cleanup
 * removed it, or the table was dropped or made again (the viewer's and search's 410 `about:blank#version-gone`, `workbench.lancekit.read_at`). The panel that
 * read says why in its own place; this holds the refusal for the page's status bar, which offers its one Refresh (the
 * dataset read again at its latest versions, every panel with it). Told by the fetch seam (`./client.ts`) for a read
 * that named versions (`at=`, `./reading.ts`), so only the page's own reads tell it.
 */

import { isHttpError } from '@sveltejs/kit';
import { ApiError } from '@workbench/explorer-api';
import { datasetOfRead, reading } from './reading.ts';

/** The table and version a refusal named: no version where the page's versions predate the table, which the dataset's
 *  description names since. */
export interface GoneVersion {
	table: string;
	version: number | null;
	/** The tag a page's address named that the table no longer has. */
	tag?: string;
	/** The version is there and cannot be read: its file is damaged, or a newer Lance wrote it. */
	unreadable?: boolean;
	/** The branch of the table that tag names a version of, where it does. */
	branch?: string;
}

const GONE_TYPE = 'about:blank#version-gone';

class VersionGone {
	/** The last refusal each dataset's reads met, with the versions it was met at (`versionsOf`, `./reading.ts`, joined),
	 *  so a refusal of older reads that lands after a Refresh is not said of the page's new versions, nor one met on
	 *  one dataset of another read at the same versions. One reactive value, so whoever reads it is told of every
	 *  refusal. */
	#met = $state.raw<ReadonlyMap<string, { at: string; gone: GoneVersion }>>(new Map());

	constructor() {
		// A page that moves a dataset to other versions has read it again: what its reads met before is no longer said.
		reading.onMove((dataset) => {
			if (!this.#met.has(dataset)) return;
			const met = new Map(this.#met);
			met.delete(dataset);
			this.#met = met;
		});
	}

	/** `res`, a 410 answering `url`: held when it is a version gone and `url` named the versions it read at, for the
	 *  dataset the read names (its address's, else the one a page reads at those versions, as the signed media door's
	 *  body names it). */
	async report(url: string, res: Response): Promise<void> {
		const params = new URL(url, 'http://url.invalid').searchParams;
		// The facts of a page opened as of a version (`?asof=`) are what its versions come from, so they name none yet.
		const named = params.has('asof') ? params.getAll('asof') : params.getAll('at');
		if (named.length === 0) return;
		const at = [...named].sort().join(',');
		const dataset = datasetOfRead(url) ?? reading.showing(at);
		if (dataset === null) return;
		const gone = goneOf(await res.json().catch(() => null));
		if (gone !== null) this.#met = new Map(this.#met).set(dataset, { at, gone });
	}

	/** The refusal held for `dataset`, where it was met at `at` (the page's versions, `readingOf` its facts): a refusal
	 *  of other versions, or of another dataset, is none of this page's. */
	of(dataset: string, at: string): GoneVersion | null {
		const met = this.#met.get(dataset);
		return met !== undefined && met.at === at ? met.gone : null;
	}
}

/** The table and version a problem body names, where it is a version gone (`about:blank#version-gone`); else null. */
function goneOf(body: unknown): GoneVersion | null {
	if (typeof body !== 'object' || body === null) return null;
	const { type, table, version, tag, branch, unreadable } = body as Record<string, unknown>;
	return type === GONE_TYPE && typeof table === 'string'
		? {
				table,
				version: typeof version === 'number' ? version : null,
				...(unreadable === true ? { unreadable } : {}),
				...(typeof tag === 'string' ? { tag } : {}),
				...(typeof branch === 'string' ? { branch } : {}),
			}
		: null;
}

export const versionGone = new VersionGone();

/** Whether `err`, a read's failure, is a version gone: the viewer and search answer 410 for that alone
 *  (`workbench.lancekit.read_at.VersionGoneError`), whether the read went through the data layer or the explorer's
 *  client. */
export function isVersionGone(err: unknown): boolean {
	if (isHttpError(err)) return err.status === 410;
	return err instanceof ApiError && err.status === 410;
}
