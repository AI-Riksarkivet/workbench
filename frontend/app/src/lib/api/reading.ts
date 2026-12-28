/**
 * The versions the open dataset's page reads its tables at: its facts' tables, `name@version@commit time` joined
 * (`GET /api/datasets/{id}`). Part of the identity of what is held of that dataset's data across the panels (a signed
 * media link, the graph's subgraph, entity and matches), so an answer read at other versions is never served for it,
 * and a page read again at newer versions reads each one again. Set by the dataset page as it opens the dataset
 * (`#lib/dock/open-dataset.ts`).
 *
 * Plain state, read when a read is keyed: a page reading other versions is mounted afresh on them, so nothing needs to
 * follow it.
 *
 * Whether an open is the status bar's Refresh is SAID, never inferred: the layout's Refresh marks it (`refreshing`)
 * before it reads the page again, and the next open of that dataset takes the mark. Any other open, a dataset opened
 * again from its link at newer versions included, opens it as a dataset opens.
 */
import type { DatasetFacts } from './datasets.api.ts';

/** One version of a table, as the facts name it: its number, and when it was committed, which says of which table. One
 *  dropped and made again under its name counts its versions from 1 again. */
export interface TableAt {
	version: number;
	committed_at: string;
}

/** `at` as a read names it (`workbench.lancekit.introspect.TableAt.written`): on a plain table's `version=`, a cell to
 *  sign, and after the table's name on `at=`. */
export function writtenVersion(at: TableAt): string {
	return `${at.version}@${at.committed_at}`;
}

/** `facts`' tables at their versions, each `<table>@<version>@<commit time>`, sorted: what every read of the dataset names
 *  (`at=`, `workbench.lancekit.read_at`). */
export function versionsOf(facts: Pick<DatasetFacts, 'tables'> | null): string[] {
	return Object.entries(facts?.tables ?? {})
		.map(([name, info]) => `${name}@${writtenVersion(info)}`)
		.sort();
}

/** `facts`' tables at their versions, as one key: the same tables at the same versions are the same key. */
export function readingOf(facts: Pick<DatasetFacts, 'tables'> | null): string {
	return versionsOf(facts).join(',');
}

/** `path` with `versions` named on it, each as one `at=` (none where `path` names any already). */
export function withVersions(path: string, versions: readonly string[]): string {
	if (versions.length === 0 || new URL(path, 'http://path.invalid').searchParams.has('at'))
		return path;
	const named = versions.map((at) => `at=${encodeURIComponent(at)}`).join('&');
	return `${path}${path.includes('?') ? '&' : '?'}${named}`;
}

/** The dataset a read of the viewer or search names in its address, any of its doors: `?dataset=`, or the dataset its
 *  path is, or is under (`/api/datasets/<id>`); null for a read whose dataset is its body's (the signed media door). */
export function datasetOfRead(url: string): string | null {
	const parsed = new URL(url, 'http://url.invalid');
	const named = parsed.searchParams.get('dataset');
	if (named !== null) return named;
	const under = /\/api\/datasets\/([^/]+)(?:\/|$)/.exec(parsed.pathname);
	return under ? decodeURIComponent(under[1] ?? '') : null;
}

/** The dataset whose page's versions a read is to name (`named`): by `?dataset=`, or in the path of a document's decoded
 *  reads (`/api/datasets/<id>/documents/...`) and of the description it suggests. Fewer doors than `datasetOfRead` knows:
 *  the dataset's own facts and versions are what the page's versions come from, its descriptor names them itself
 *  (`./explore.api.ts`), and a plain table's reads name their table's (`version=`). */
function datasetNamed(url: URL): string | null {
	const named = url.searchParams.get('dataset');
	if (named !== null) return named;
	const read = /^\/api\/datasets\/([^/]+)\/(?:documents\/|descriptor\/suggestion$)/.exec(
		url.pathname,
	);
	return read ? decodeURIComponent(read[1] ?? '') : null;
}

class Reading {
	#dataset: string | null = null;
	#at = '';
	#versions: string[] = [];
	/** Whether the dataset's page is shown: only its reads name its versions. A project's canvas reads the same dataset
	 *  at its latest, as every read outside the page does. */
	#shown = false;
	/** The dataset the Refresh under way reads again, until its open takes the mark. */
	#refreshing: string | null = null;
	/** Whether the last `set` was a Refresh's open. */
	#refreshed = false;
	/** The hold the last `set` gave. */
	#hold = 0;
	/** The dataset whose page is shown again from what was just read of it (`asRead`). */
	#asRead: string | null = null;
	readonly #moves: ((dataset: string, at: string) => void)[] = [];

	/** The status bar's Refresh of `dataset` is about to read the page again: its next open keeps what the reader had. */
	refreshing(dataset: string): void {
		this.#refreshing = dataset;
	}

	/** The Refresh of `dataset` is done, opened or not: a later open is no Refresh's. */
	refreshDone(dataset: string): void {
		if (this.#refreshing === dataset) this.#refreshing = null;
	}

	/** Run `load`, which shows `dataset`'s page again after its facts and descriptor were read again: the page's load
	 *  takes both as they are held (`isAsRead`), however long reading them took, and asks for neither a second time. */
	async asRead(dataset: string, load: () => Promise<void>): Promise<void> {
		this.#asRead = dataset;
		try {
			await load();
		} finally {
			if (this.#asRead === dataset) this.#asRead = null;
		}
	}

	/** Whether `dataset`'s page is being shown again from what was just read of it. */
	isAsRead(dataset: string): boolean {
		return this.#asRead === dataset;
	}

	/** Read `dataset` at `versions` (`versionsOf` its facts) from now on. Answers the page's hold on them, which its
	 *  `leave` hands back: a page mounted again takes a new one before the old one goes (Svelte builds a `{#key}`'s new
	 *  branch before it destroys the old), so only the latest hold lets go. */
	set(dataset: string, versions: readonly string[]): number {
		const refreshed = this.#refreshing === dataset && this.#dataset === dataset;
		if (this.#refreshing === dataset) this.#refreshing = null;
		this.#dataset = dataset;
		this.#versions = [...versions];
		this.#at = versions.join(',');
		this.#refreshed = refreshed;
		this.#shown = true;
		this.#hold += 1;
		for (const moved of this.#moves) moved(dataset, this.#at);
		return this.#hold;
	}

	/** The page that took `hold` is gone: reads of its dataset no longer name its versions, unless a page set them
	 *  again since (it left them as they are). Answers whether they no longer do. */
	leave(hold: number): boolean {
		if (hold !== this.#hold) return false;
		this.#shown = false;
		return true;
	}

	/** The dataset whose page reads it at `at` (`versionsOf` its facts, joined), if one is shown so now. */
	showing(at: string): string | null {
		return this.#shown && this.#at === at ? this.#dataset : null;
	}

	/** Call `moved(dataset, at)` whenever a page reads `dataset` at `at` from now on: what is held of the dataset at
	 *  other versions may be let go. */
	onMove(moved: (dataset: string, at: string) => void): void {
		this.#moves.push(moved);
	}

	/** `path`, a read of the viewer or search, with the versions its dataset's page reads at named on it (`at=`), where
	 *  it reads the dataset that page shows; else as it is. */
	named(path: string): string {
		if (!this.#shown || this.#dataset === null) return path;
		const dataset = datasetNamed(new URL(path, 'http://path.invalid'));
		return dataset === this.#dataset ? withVersions(path, this.#versions) : path;
	}

	/** The versions `dataset`'s page reads it at (`versionsOf` its facts), or none where no page shows it. */
	versions(dataset: string): string[] {
		return this.#shown && this.#dataset === dataset ? [...this.#versions] : [];
	}

	/** The version `dataset`'s page reads `table` at, `<version>@<commit time>`; null where no page shows it. */
	versionOf(dataset: string, table: string): string | null {
		const named = `${table}@`;
		const at = this.versions(dataset).find((version) => version.startsWith(named));
		return at?.slice(named.length) ?? null;
	}

	/** Whether `dataset` was last opened by the status bar's Refresh (the page mounted again on it), so the page keeps
	 *  what the reader had rather than opening as the dataset opens (its default view). */
	refreshed(dataset: string): boolean {
		return this.#dataset === dataset && this.#refreshed;
	}

	/** The versions `dataset` is read at, as its reads name them: '' for a dataset no page shows, read at its latest. */
	at(dataset: string): string {
		return this.#shown && this.#dataset === dataset ? this.#at : '';
	}
}

export const reading = new Reading();

/** Have `read` forget, whenever a page moves a dataset to other versions, what it holds of that dataset at versions a
 *  page named before (`of` gives an instance's dataset and its `at`, '' for none): no page reads them any more, and each
 *  Refresh would otherwise add an instance kept for the page life. What it holds at none (a read off the page) stays. */
export function forgetOtherVersions<A>(
	read: { forget(stale: (input: A) => boolean): void },
	of: (input: A) => { dataset: string; at: string },
): void {
	reading.onMove((dataset, at) =>
		read.forget((input) => {
			const held = of(input);
			return held.dataset === dataset && held.at !== '' && held.at !== at;
		}),
	);
}
