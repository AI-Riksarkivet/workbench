/**
 * The labels published from a dataset (`viewer.api.v1.endpoints.labels`): the publishes the reader may read the labels
 * of, one item's labels of one of them, and how many of them are of items that are gone. Each is a read as the person,
 * of the dataset at the versions its page reads and of the labels table at the version the list names.
 *
 * A lakehouse's lineage names the tables written from a dataset, but none for an item sent with no version of its table,
 * nor for another source's. So the annotator is asked too, whatever the source: it names the tables that projects the
 * reader may view published to, and the viewer opens each as the reader, as it does every table.
 */
import type { Table } from 'apache-arrow';
import * as v from 'valibot';
import { labelFormatRefusal } from '@workbench/labeling/label-format';
import { stored } from '#lib/reads.svelte.ts';
import { answerEntry, readBytes, readJSON, type ApiResult } from './client.ts';
import { descriptorRevisionQuery } from './descriptor-revision.ts';
import { PeopleSchema, type People } from './projects.types.ts';
import { reading, withVersions } from './reading.ts';
import { serviceUrl } from './services.ts';

const enc = encodeURIComponent;

const PublishSchema = v.object({
	/** The labels table by its qualified name, and the version to read it at. */
	table: v.string(),
	at: v.string(),
	project_id: v.string(),
	project: v.nullable(v.string()),
	publish_id: v.string(),
	published_at: v.nullable(v.string()),
	/** The items whose labels were accepted, of every dataset the project labelled. */
	items: v.nullable(v.number()),
	rows: v.number(),
	/** The rows the whole publish has: more than `rows` while it is being written, or was given up. */
	of_rows: v.nullable(v.number()),
	/** The project's classes as it had them when it published, each after the one it stands under. */
	classes: v.array(
		v.object({
			name: v.string(),
			colour: v.nullable(v.string()),
			parent: v.nullable(v.string()),
			group: v.boolean(),
		}),
	),
	/** Why this release cannot draw its labels, or null where it draws them. */
	undrawn: v.nullable(v.string()),
});
export type Publish = v.InferOutput<typeof PublishSchema>;

const ListingSchema = v.object({
	publishes: v.array(PublishSchema),
	said: v.array(v.string()),
});
export interface PublishListing extends v.InferOutput<typeof ListingSchema> {
	/** The names of who worked on the publishes' projects, of those the reader may view (`annotator.people`). */
	people: People;
}

const PublishedTables = v.object({
	tables: v.array(v.string()),
	more: v.boolean(),
	people: PeopleSchema,
});

/** How long a list is waited for: it opens each table the lineage names, on a lakehouse that may be slow. */
const LIST_TIMEOUT_MS = 30_000;

/** `path` under dataset `id`'s labels, at the versions its page reads. */
const labelsUrl = (id: string, path: string, params: URLSearchParams): string => {
	const query = params.size > 0 ? `?${params}` : '';
	const revision = descriptorRevisionQuery(id);
	const more = revision === '' ? query : query === '' ? revision : `${query}&${revision.slice(1)}`;
	return serviceUrl(
		'viewer',
		withVersions(`/api/datasets/${enc(id)}/labels${path}${more}`, reading.versions(id)),
	);
};

/** The publishes of dataset `id`'s labels the reader may read. `sought` (what an address or a view shows) are looked for
 *  first where the lakehouse names more tables than are looked at. */
export async function publishedLabels(
	id: string,
	sought: readonly string[],
): Promise<ApiResult<PublishListing>> {
	const told = await readJSON(
		serviceUrl('annotator', `/published?${new URLSearchParams({ dataset: id })}`),
		PublishedTables,
		'the annotator',
	);
	const params = new URLSearchParams([
		...(told.ok ? told.data.tables : []).map((table) => ['table', table]),
		...sought.map((publish) => ['publish', publish]),
	]);
	const listed = await readJSON(labelsUrl(id, '', params), ListingSchema, 'the viewer', {
		timeoutMs: LIST_TIMEOUT_MS,
	});
	if (!listed.ok) return listed;
	const more = told.ok
		? told.data.more
			? ['Only the tables published last are listed']
			: []
		: [`Not every publish may be listed: ${told.detail}`];
	return {
		ok: true,
		data: {
			...listed.data,
			said: [...listed.data.said, ...more],
			people: told.ok ? told.data.people : {},
		},
	};
}

const Facts = v.object({
	cut: v.nullable(v.string()),
	/** How many labels had a text cut, or a mask, an outline or their fields left out, for its length. */
	shortened: v.number(),
	/** The versions of the items' table the labels were made on that are not the one the page reads. */
	other_versions: v.array(v.number()),
	/** Whether the items' table was made again since. */
	made_again: v.boolean(),
});

/** One item's labels of one publish, as the shared label layer draws them. */
export interface ItemLabels {
	table: Table;
	/** Which labels a bound kept, where it left some out. */
	cut: string | null;
	/** How many of them had something too long to be read whole. */
	shortened: number;
	otherVersions: readonly number[];
	madeAgain: boolean;
}

/** The labels publish `table` holds of the item `key` names among the rows `search` lists, or with `document` of every item of its document. */
export const itemLabels = stored(
	'unchecked',
	async ({
		dataset,
		key,
		search,
		table,
		at,
		document,
	}: {
		dataset: string;
		key: readonly string[];
		search: string | null;
		table: string;
		at: string;
		document: boolean;
	}): Promise<ApiResult<ItemLabels>> => {
		const params = new URLSearchParams(key.map((value) => ['key', value]));
		params.set('table', table);
		params.set('version', at);
		if (search !== null) params.set('search', search);
		if (document) params.set('document', 'true');
		const url = labelsUrl(dataset, '/item', params);
		const answer = await readBytes(url, 'the viewer');
		if (!answer.ok) return answer;
		const labels = answerEntry('published labels', url, answer.data).derive(
			'labels',
			({ rows }) => {
				const refusal = labelFormatRefusal(rows.table.schema.metadata);
				const facts = v.safeParse(Facts, rows.metaJson('labels'));
				if (refusal !== null || !facts.success)
					return { refusal: refusal ?? 'does not say what it holds' };
				return {
					table: rows.table,
					cut: facts.output.cut,
					shortened: facts.output.shortened,
					otherVersions: facts.output.other_versions,
					madeAgain: facts.output.made_again,
				};
			},
		);
		return 'refusal' in labels
			? { ok: false, status: 502, detail: `the viewer answered a table that ${labels.refusal}` }
			: { ok: true, data: labels };
	},
);

const GoneSchema = v.object({
	made_at: v.string(),
	items: v.number(),
	gone: v.nullable(v.number()),
	labels: v.nullable(v.number()),
	examples: v.array(v.array(v.string())),
	/** Why nothing was counted, or why not everything was. */
	said: v.nullable(v.string()),
});
export type GoneLabels = v.InferOutput<typeof GoneSchema>;

/** Count the labels of `publish` whose item dataset `id` holds no more, until `signal` gives it up. Asked for by a
 *  person alone, so no read of the app's data layer: nothing asks it again. */
export const countGone = (
	id: string,
	publish: Pick<Publish, 'table' | 'at'>,
	signal: AbortSignal,
): Promise<ApiResult<GoneLabels>> =>
	readJSON(
		labelsUrl(id, '/gone', new URLSearchParams({ table: publish.table, version: publish.at })),
		GoneSchema,
		'the viewer',
		{ signal, timeoutMs: LIST_TIMEOUT_MS },
	);
