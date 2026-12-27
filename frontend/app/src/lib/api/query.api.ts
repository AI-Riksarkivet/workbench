/**
 * A person's read-only query of a dataset, asked of the viewer as them (`docs/design/data-path.md` §11): SQL over its
 * tables, or Cypher over the graph its description states. Its doors answer one page of the rows, and what it is a page of
 * (`POST /api/datasets/{id}/query`), what an answer in Cypher draws (`…/query/graph`), and the dataset's items an answer
 * names (`…/query/items`).
 *
 * Not a cached read: pressing Run again runs it again, where the viewer may answer what it keeps. Its statement is the
 * request's body, never an address. Aborting the request is how a query is cancelled: the viewer ends the process of one
 * nobody waits for.
 */
import * as v from 'valibot';
import type { Rows } from '@workbench/arrow/rows';
import type { Entry } from '@workbench/arrow/store';
import { COLUMN_KINDS } from '@workbench/explorer-api/row-filters';
import { answerEntry, readBytes, type ApiResult } from './client.ts';
import type { GraphPart } from '@workbench/graph';
import { partsOf } from './graph.api.ts';
import { withVersions } from './reading.ts';
import { serviceUrl } from './services.ts';

/** The most a query may run and answer (`viewer.services.queries`: `QUERY_SECONDS`, `MAX_ROWS`), as the page says it before
 *  one is run; the viewer names what struck. */
export const QUERY_SECONDS = 15;
export const QUERY_ROWS = 10_000;

/** The rows one page of an answer holds. */
const QUERY_PAGE = 100;

/** How long one ask is waited for: the viewer stops a query itself within 17 s. */
const QUERY_TIMEOUT_MS = 30_000;

/** What a query is written in: SQL over the dataset's tables, Cypher over the graph its description states. */
const LanguageSchema = v.picklist(['sql', 'cypher']);
export type Language = v.InferOutput<typeof LanguageSchema>;

/** The most the viewer takes of a query (`viewer.services.queries.AnswerRequest`): the characters of its text, of a value and
 *  of a value's name, and how many values. */
const MOST = { text: 10_000, value: 1_000, name: 64, values: 32 };

/** A value for one of a query's `$names`: what a person typed, and what they say it is. The viewer reads it, so a whole
 *  number too long for a browser's arrives as it was typed. */
const GivenSchema = v.object({
	type: v.picklist(['text', 'integer', 'number', 'boolean']),
	value: v.pipe(v.string(), v.maxLength(MOST.value)),
});
export type Given = Readonly<v.InferOutput<typeof GivenSchema>>;

/** A query as it is asked, and as one is kept: its text, and a value for each of its `$names`, no larger than the viewer
 *  takes one ({@link oversized} says it in words). */
export const AskedSchema = v.object({
	language: LanguageSchema,
	text: v.pipe(v.string(), v.minLength(1), v.maxLength(MOST.text)),
	parameters: v.pipe(
		v.record(
			v.pipe(v.string(), v.regex(/^[\p{Alphabetic}\p{N}_]+$/u), v.maxLength(MOST.name)),
			GivenSchema,
		),
		v.maxEntries(MOST.values),
	),
});
export type Asked = Readonly<v.InferOutput<typeof AskedSchema>>;

/** How `asked` is larger than the viewer takes a query, by the first bound it is past; null where it is not. */
export function oversized({ text, parameters }: Asked): string | null {
	const longer = (what: string, said: string, most: number): string[] =>
		said.length > most ? [`${what} is longer than ${most.toLocaleString()} characters`] : [];
	const given = Object.entries(parameters);
	const [first] = [
		...longer('the query', text, MOST.text),
		...(given.length > MOST.values ? [`the query waits for more than ${MOST.values} values`] : []),
		...given.flatMap(([name, { value }]) => [
			...longer(`the name $${name.slice(0, 20)}…`, name, MOST.name),
			...longer(`the value of $${name}`, value, MOST.value),
		]),
	];
	return first ?? null;
}

/** Whose answer a door is asked for: a query of `dataset`, whose tables are read at `versions`, and the answer an earlier
 *  page was of, as that page names it. */
export interface Asking {
	dataset: string;
	versions: readonly string[];
	asked: Asked;
	answer: string | null;
}

const ResultColumn = v.object({
	name: v.string(),
	arrow_type: v.string(),
	kind: v.picklist(COLUMN_KINDS),
	dim: v.nullable(v.number()),
	/** What it names of the graph asked: nodes, a relationship's ends, or whole relationships and paths. */
	graph: v.nullable(
		v.object({ of: v.picklist(['nodes', 'source', 'target', 'relationships', 'paths']) }),
	),
});
export type ResultColumn = v.InferOutput<typeof ResultColumn>;

/** The bound that left rows out of an answer, and its value in words. */
const QueryCut = v.object({ bound: v.string(), value: v.string() });

const QueryPageMeta = v.object({
	columns: v.array(ResultColumn),
	total: v.number(),
	offset: v.number(),
	limit: v.number(),
	/** The answer this is a page of, which a later page's request names. */
	answer: v.string(),
	/** Whether the query orders its rows; else they stand in the order of their columns. */
	ordered: v.boolean(),
	cut: v.nullable(QueryCut),
	/** The columns a `*` named that hold media, and are left out. */
	left_out: v.array(v.string()),
});

/** One page of an answer. Its columns are read by their place: two may share a name. */
export type QueryPage = v.InferOutput<typeof QueryPageMeta> & { rows: Rows };

const DrawnMeta = v.object({ named: v.number(), missing: v.number(), every: v.boolean() });

const More = v.object({ more: v.number() });

/** What an answer in Cypher draws, and lists. */
export interface DrawnAnswer {
	part: GraphPart;
	/** The passages it names, by their ids, which no graph draws, and how many it names past those. */
	passages: readonly string[];
	more: number;
	/** How many nodes it names, drawn or not, and how many of them the graph as it was read does not hold. */
	named: number;
	missing: number;
	/** Whether every relationship among the nodes drawn is, and not those alone the query returns. */
	every: boolean;
	/** What the read of the graph left out. */
	cut: string | null;
}

const Place = v.object({ line: v.number(), column: v.number(), length: v.number() });
/** Where in the text a refusal points: its line and column from 1, in characters. */
export type QueryPlace = v.InferOutput<typeof Place>;

/** What a refusal names beside its words: the rule or the bound, and the place. */
const Refusal = v.object({ reason: v.optional(v.string()), at: v.optional(v.nullable(Place)) });

export function refusalOf(extensions: Record<string, unknown> | undefined): {
	reason: string | null;
	at: QueryPlace | null;
} {
	const read = v.safeParse(Refusal, extensions ?? {});
	return read.success
		? { reason: read.output.reason ?? null, at: read.output.at ?? null }
		: { reason: null, at: null };
}

/** Ask `door`, and `read` what it answers. A refusal, a viewer that is away and an answer that cannot be read are each the
 *  result's failure, never a throw. */
async function ask<T>(
	door: 'query' | 'query/graph' | 'query/items',
	{ dataset, versions, asked, answer }: Asking,
	page: object,
	signal: AbortSignal,
	read: (entry: Entry) => T,
): Promise<ApiResult<T>> {
	const url = serviceUrl(
		'viewer',
		withVersions(`/api/datasets/${encodeURIComponent(dataset)}/${door}`, versions),
	);
	const body = JSON.stringify({ ...asked, ...page, ...(answer === null ? {} : { answer }) });
	try {
		const answered = await readBytes(url, 'the viewer', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body,
			signal,
			timeoutMs: QUERY_TIMEOUT_MS,
		});
		if (!answered.ok) return answered;
		return {
			ok: true,
			data: read(answerEntry(door, `${url} ${body}`, { ...answered.data, etag: null })),
		};
	} catch (err) {
		return {
			ok: false,
			status: 502,
			detail: `the viewer’s answer could not be read: ${String(err)}`,
		};
	}
}

/** The page of an answer's rows at `offset`. */
export const askQuery = (
	asking: Asking,
	offset: number,
	signal: AbortSignal,
): Promise<ApiResult<QueryPage>> =>
	ask('query', asking, { offset, limit: QUERY_PAGE }, signal, ({ rows }) => ({
		...v.parse(QueryPageMeta, rows.metaJson('page')),
		rows,
	}));

/** What an answer in Cypher draws. */
export const drawAnswer = (asking: Asking, signal: AbortSignal): Promise<ApiResult<DrawnAnswer>> =>
	ask('query/graph', asking, {}, signal, (entry) => {
		const { nodes, part } = partsOf(entry, 'the query’s graph');
		if (nodes.meta('built') !== 'true') throw new Error('the dataset’s graph is not built yet');
		const passages = entry.part('passages');
		if (!passages) throw new Error('the query’s graph did not answer the passages it names');
		return {
			part,
			passages: passages.texts('id').filter((id) => id !== null),
			...v.parse(More, { more: passages.metaJson('more') }),
			...v.parse(DrawnMeta, {
				named: nodes.metaJson('named'),
				missing: nodes.metaJson('missing'),
				every: nodes.metaJson('every'),
			}),
			cut: nodes.meta('cut'),
		};
	});

const ItemsMeta = v.object({
	named: v.number(),
	missing: v.number(),
	cut: v.nullable(QueryCut),
});

/** The dataset's items an answer names by their key, which it holds every column of. */
export interface AnsweredItems {
	/** Their row ids, in the order the answer's rows name them. */
	rowids: number[];
	/** How many different ones it names, and how many of them the items' table holds none of. */
	named: number;
	missing: number;
	/** The bound that left rows out of the answer, whose items are then not among these. */
	cut: v.InferOutput<typeof QueryCut> | null;
}

/** The items an answer of the query names. */
export const answeredItems = (
	asking: Asking,
	signal: AbortSignal,
): Promise<ApiResult<AnsweredItems>> =>
	ask('query/items', asking, {}, signal, ({ rows }) => ({
		rowids: Array.from(rows.numbers('rowid')),
		...v.parse(ItemsMeta, {
			named: rows.metaJson('named'),
			missing: rows.metaJson('missing'),
			cut: rows.metaJson('cut'),
		}),
	}));
