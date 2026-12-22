import { Int64, Utf8 } from 'apache-arrow';
import { answerBytes, tableOf } from './arrow-answer';

// The stand-in viewer's SQL door (`viewer.services.sql_query`): it runs no SQL, and answers what a statement says it is
// about, as the viewer answers it. `FOREVER` never ends; `BIG` answers the most rows a query may, cut; `NONE` answers no
// row; `typo` is a name no table has, refused at its place; any other counts the rows of each letter.

export interface AskedQuery {
	sql: string;
	offset?: number;
	limit?: number;
	answer?: string;
}

export const FOREVER = 'SELECT 1 AS forever';
export const BIG = 'SELECT n FROM big';
export const NONE = 'SELECT doc_id FROM documents WHERE false';

/** The digest a page of `BIG` names, and the one a page asked for past {@link CHANGED} is refused for. */
const ANSWER = 'a'.repeat(32);
/** The page of `BIG` from which the stand-in's rows are other ones. */
export const CHANGED = 200;

type Answer = { bytes: Uint8Array } | { refused: object; status: number };

const column = (name: string, kind: 'text' | 'integer') => ({
	name,
	kind,
	arrow_type: kind === 'text' ? 'string' : 'int64',
	dim: null,
});

function answered(
	columns: ReturnType<typeof column>[],
	rows: Record<string, unknown>[],
	page: object,
): Answer {
	return {
		bytes: answerBytes(
			tableOf(rows, {
				columns: columns.map((c) => c.name),
				types: Object.fromEntries(
					columns.map((c) => [c.name, c.kind === 'text' ? new Utf8() : new Int64()]),
				),
				metadata: {
					page: JSON.stringify({
						columns,
						total: rows.length,
						offset: 0,
						limit: 100,
						answer: ANSWER,
						ordered: true,
						cut: null,
						left_out: [],
						...page,
					}),
				},
			}),
		),
	};
}

export async function askedQuery(
	{ sql, offset = 0, limit = 100, answer }: AskedQuery,
	left: AbortSignal,
): Promise<Answer> {
	if (sql === FOREVER)
		await new Promise<void>((resolve) => left.addEventListener('abort', () => resolve()));
	const typo = sql.split('\n').findIndex((line) => line.includes('typo'));
	if (typo !== -1)
		return {
			status: 422,
			refused: {
				type: 'about:blank#query-refused',
				title: 'Unprocessable Content',
				status: 422,
				detail: 'No field named typo. Valid fields are documents.doc_id, documents.title.',
				reason: 'plan',
				at: { line: typo + 1, column: sql.split('\n')[typo]!.indexOf('typo') + 1, length: 4 },
			},
		};
	if (sql === NONE) return answered([column('doc_id', 'text')], [], {});
	if (sql === BIG) {
		if (offset > 0 && (answer !== ANSWER || offset >= CHANGED))
			return {
				status: 409,
				refused: {
					type: 'about:blank#query-answer-changed',
					status: 409,
					detail: 'The query answered other rows this time than the page before.',
				},
			};
		return answered(
			[column('n', 'integer')],
			Array.from({ length: limit }, (_, i) => ({ n: BigInt(offset + i) })),
			{
				total: 10_000,
				offset,
				limit,
				ordered: false,
				cut: { bound: 'rows a query answers', value: '10,000' },
			},
		);
	}
	return answered(
		[column('doc_id', 'text'), column('n', 'integer')],
		[
			{ doc_id: 'letter-001', n: 12n },
			{ doc_id: 'letter-002', n: 7n },
			{ doc_id: null, n: 1n },
		],
		{ left_out: ['media'] },
	);
}
