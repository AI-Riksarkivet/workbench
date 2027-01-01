/**
 * The datasets page as a gallery: what a dataset is called for a person, what it is, and which of them the address
 * asks for. Pure, over what the list and each dataset's summary answered; nothing here reads.
 */
import type { DatasetSummary, OpenedSummary, SourceListing } from '#lib/api/datasets.api.ts';
import { datasetName } from '#lib/dataset-label.ts';

export type Facts = NonNullable<OpenedSummary['facts']>;

/** What a dataset is: the media its descriptor says its items are, or a table where nothing describes it (or its
 *  description names neither documents nor items), and apart from them the tables that publishes wrote. */
export const KINDS = ['image', 'video', 'audio', 'text', 'table', 'labels'] as const;
export type Kind = (typeof KINDS)[number];

/** Each kind as the filter names many of it. */
export const KIND_NAMES: Record<Kind, string> = {
	image: 'Pictures',
	video: 'Film',
	audio: 'Sound',
	text: 'Text',
	table: 'Tables',
	labels: 'Published labels',
};

export const kindOf = (facts: Facts): Kind =>
	facts.published_labels ? 'labels' : (facts.shown?.kind ?? 'table');

export const rowsOf = (facts: Facts): number =>
	Object.values(facts.tables).reduce((sum, t) => sum + t.row_count, 0);

export const SORTS = ['name', 'rows'] as const;
export type Sort = (typeof SORTS)[number];

/** What the page is asked to show; `null` for a kind or a source is any. */
export interface GalleryQuery {
	q: string;
	kind: Kind | null;
	source: string | null;
	sort: Sort;
}
export const EVERYTHING: GalleryQuery = { q: '', kind: null, source: null, sort: 'name' };

export function readGalleryQuery(params: Pick<URLSearchParams, 'get'>): GalleryQuery {
	return {
		q: params.get('q') ?? '',
		kind: KINDS.find((k) => k === params.get('kind')) ?? null,
		source: params.get('source') || null,
		sort: SORTS.find((s) => s === params.get('sort')) ?? 'name',
	};
}

/** `held` with the gallery's part of the address written into it, what is the default left out. */
export function writeGalleryQuery(query: GalleryQuery, held: URLSearchParams): URLSearchParams {
	const out = new URLSearchParams(held);
	const parts = {
		q: query.q,
		kind: query.kind,
		source: query.source,
		sort: query.sort === 'name' ? null : query.sort,
	};
	for (const [name, value] of Object.entries(parts)) {
		if (value) out.set(name, value);
		else out.delete(name);
	}
	return out;
}

/** A dataset's facts once its summary was read, null until then and for one that cannot be opened. */
export type FactsOf = (id: string) => Facts | null;

/** How many datasets of each kind the sources hold, of those read. */
export function kindCounts(
	sources: readonly SourceListing[],
	factsOf: FactsOf,
): Partial<Record<Kind, number>> {
	const out: Partial<Record<Kind, number>> = {};
	for (const { datasets } of sources)
		for (const { id } of datasets) {
			const facts = factsOf(id);
			if (facts) out[kindOf(facts)] = (out[kindOf(facts)] ?? 0) + 1;
		}
	return out;
}

/** One source and the datasets of it the page shows. */
export interface Shelf {
	source: SourceListing;
	datasets: DatasetSummary[];
}

/** The sources in the order they are declared, each with the datasets the query keeps, in its order. A source with none
 *  left is not a shelf, unless nothing was asked, where it says for itself that it shows nothing. */
export function shelves(
	sources: readonly SourceListing[],
	factsOf: FactsOf,
	query: GalleryQuery,
): Shelf[] {
	const words = query.q.toLowerCase().split(/\s+/).filter(Boolean);
	const narrowed = words.length > 0 || query.kind !== null;
	const found = (source: SourceListing, dataset: DatasetSummary): boolean => {
		const facts = factsOf(dataset.id);
		if (query.kind !== null && (facts === null || kindOf(facts) !== query.kind)) return false;
		const said = [datasetName(dataset.id), dataset.id, source.title, ...dataset.tables]
			.join(' ')
			.toLowerCase();
		return words.every((word) => said.includes(word));
	};
	const size = (d: DatasetSummary): number => {
		const facts = factsOf(d.id);
		return facts === null ? -1 : rowsOf(facts);
	};
	const byName = (a: DatasetSummary, b: DatasetSummary): number =>
		datasetName(a.id).localeCompare(datasetName(b.id)) || a.id.localeCompare(b.id);
	return sources
		.filter((source) => query.source === null || source.name === query.source)
		.map((source) => ({
			source,
			datasets: source.datasets
				.filter((d) => found(source, d))
				.sort((a, b) => (query.sort === 'rows' ? size(b) - size(a) : 0) || byName(a, b)),
		}))
		.filter((shelf) => shelf.datasets.length > 0 || !narrowed);
}
