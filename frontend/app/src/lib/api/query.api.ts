/**
 * A person's read-only SQL over a dataset's tables, asked of the viewer as them (`POST /api/datasets/{id}/query`,
 * `docs/design/data-path.md` §11): one page of the answer, and what it is a page of. Not a cached read: pressing Run
 * again runs it again, where the viewer may answer what it keeps. Its statement is the request's body, never an address.
 * Aborting the request is how a query is cancelled: the viewer ends the process of one nobody waits for.
 */
import * as v from 'valibot';
import type { Rows } from '@workbench/explorer-api';
import { COLUMN_KINDS } from './datasets.api.ts';
import { answerEntry, readBytes, type ApiResult } from './client.ts';
import { withVersions } from './reading.ts';
import { serviceUrl } from './services.ts';

/** The most a statement may run and answer (`viewer.services.sql_query`: `QUERY_SECONDS`, `MAX_ROWS`), as the page says
 *  it before one is run; the viewer names what struck. */
export const QUERY_SECONDS = 15;
export const QUERY_ROWS = 10_000;

/** The rows one page of an answer holds. */
const QUERY_PAGE = 100;

/** How long one ask is waited for: the viewer stops a statement itself within 17 s. */
const QUERY_TIMEOUT_MS = 30_000;

const ResultColumn = v.object({
	name: v.string(),
	arrow_type: v.string(),
	kind: v.picklist(COLUMN_KINDS),
	dim: v.nullable(v.number()),
});
export type ResultColumn = v.InferOutput<typeof ResultColumn>;

const QueryPageMeta = v.object({
	columns: v.array(ResultColumn),
	total: v.number(),
	offset: v.number(),
	limit: v.number(),
	/** The answer this is a page of, which a later page's request names. */
	answer: v.string(),
	/** Whether the statement orders its rows; else they stand in the order of their columns. */
	ordered: v.boolean(),
	cut: v.nullable(v.object({ bound: v.string(), value: v.string() })),
	/** The columns a `*` named that hold media, and are left out. */
	left_out: v.array(v.string()),
});

/** One page of an answer. Its columns are read by their place: two may share a name. */
export type QueryPage = v.InferOutput<typeof QueryPageMeta> & { rows: Rows };

const Place = v.object({ line: v.number(), column: v.number(), length: v.number() });
/** Where in the statement a refusal points: its line and column from 1, in characters. */
export type SqlPlace = v.InferOutput<typeof Place>;

/** What a refusal names beside its words: the rule or the bound, and the place. */
const Refusal = v.object({ reason: v.optional(v.string()), at: v.optional(v.nullable(Place)) });

export function refusalOf(extensions: Record<string, unknown> | undefined): {
	reason: string | null;
	at: SqlPlace | null;
} {
	const read = v.safeParse(Refusal, extensions ?? {});
	return read.success
		? { reason: read.output.reason ?? null, at: read.output.at ?? null }
		: { reason: null, at: null };
}

/** Ask `sql` of `dataset`, whose tables are read at `versions`: the page at `offset`, of `answer` where it is a later one. */
export async function askQuery(
	{
		dataset,
		versions,
		sql,
		offset = 0,
		answer = null,
	}: {
		dataset: string;
		versions: readonly string[];
		sql: string;
		offset?: number;
		answer?: string | null;
	},
	signal: AbortSignal,
): Promise<ApiResult<QueryPage>> {
	const url = serviceUrl(
		'viewer',
		withVersions(`/api/datasets/${encodeURIComponent(dataset)}/query`, versions),
	);
	const body = JSON.stringify({
		sql,
		offset,
		limit: QUERY_PAGE,
		...(answer === null ? {} : { answer }),
	});
	try {
		const read = await readBytes(url, 'the viewer', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body,
			signal,
			timeoutMs: QUERY_TIMEOUT_MS,
		});
		if (!read.ok) return read;
		const { rows } = answerEntry('query', `${url} ${body}`, { ...read.data, etag: null });
		const meta = v.safeParse(QueryPageMeta, rows.metaJson('page'));
		return meta.success
			? { ok: true, data: { ...meta.output, rows } }
			: {
					ok: false,
					status: 502,
					detail: `the viewer answered a page without its envelope: ${v.summarize(meta.issues)}`,
				};
	} catch (err) {
		return {
			ok: false,
			status: 502,
			detail: `the viewer’s answer could not be read: ${String(err)}`,
		};
	}
}
