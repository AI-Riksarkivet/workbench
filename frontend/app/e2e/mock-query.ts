import { Int64, Utf8 } from 'apache-arrow';
import { answerBytes, tableOf } from './arrow-answer';
import { drawnAnswer, type Edge, type Graph } from './mock-graph';

// The stand-in viewer's query doors (`viewer.services.queries`): they run nothing, and answer what a query says it is about,
// as the viewer answers it. In SQL, `FOREVER` never ends; `BIG` answers the most rows a query may, cut; `NONE` answers no
// row; `ITEMS` names two items by their key, and one the dataset does not hold; any other counts the rows of each letter. In Cypher, one that returns a node or a relationship answers every
// relationship of the graph, or those of the node `$name` says, with the two nodes each joins; any other counts the nodes of
// each type. `typo` is a name nothing has, refused at its place, and a relationship of no type is refused, the letters' keys
// being text.

export interface AskedQuery {
	language: 'sql' | 'cypher';
	text: string;
	parameters: Record<string, { type: string; value: string }>;
	offset?: number;
	limit?: number;
	answer?: string;
}

export const FOREVER = 'SELECT 1 AS forever';
export const BIG = 'SELECT n FROM big';
export const NONE = 'SELECT doc_id FROM documents WHERE false';

export const ITEMS = 'SELECT doc_id, chunk_id FROM chunks LIMIT 3';

/** The digest a page of `BIG` names, and the one a page asked for past {@link CHANGED} is refused for. */
const ANSWER = 'a'.repeat(32);
/** The page of `BIG` from which the stand-in's rows are other ones. */
export const CHANGED = 200;

type Answer = { bytes: Uint8Array } | { refused: object; status: number };

const column = (
	name: string,
	kind: 'text' | 'integer',
	of: 'nodes' | 'source' | 'target' | null = null,
) => ({
	name,
	kind,
	arrow_type: kind === 'text' ? 'string' : 'int64',
	dim: null,
	graph: of && { of },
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

const refusal = (detail: string, at: object | null = null): Answer => ({
	status: 422,
	refused: {
		type: 'about:blank#query-refused',
		title: 'Unprocessable Content',
		status: 422,
		detail,
		reason: 'plan',
		at,
	},
});

const nameOf = ({ entities }: Graph, id: string): string =>
	entities.find((e) => e.id === id)?.name ?? '';

/** The relationships an answer in Cypher is of. */
const edgesOf = (graph: Graph, { parameters }: AskedQuery): Edge[] =>
	graph.edges.filter(({ source, target }) =>
		parameters.name
			? [source, target].some((id) => nameOf(graph, id) === parameters.name?.value)
			: true,
	);

/** Whether a query returns what it names itself after `opens`: `RETURN a` or `RETURN a.name, r`, and not `RETURN a.name` or
 *  `RETURN count(a)`. */
const returns = (opens: string, { text }: AskedQuery): boolean =>
	new RegExp(String.raw`${opens}(\w+):[^]*\bRETURN ([^]*, )?\1\b(?![.(])`).test(text);

function cypherRows(graph: Graph, asked: AskedQuery): Answer {
	if (returns('[([]', asked))
		return answered(
			[
				column('a.entity_id', 'text', 'nodes'),
				column('r.source_entity_id', 'text', 'source'),
				column('r.target_entity_id', 'text', 'target'),
				column('r.description', 'text'),
				column('b.entity_id', 'text', 'nodes'),
				column('b.name', 'text'),
			],
			edgesOf(graph, asked).map((edge) => {
				const [source, target] = [edge.source, edge.target].map((id) => id.replace('Entity:', ''));
				return {
					'a.entity_id': source,
					'r.source_entity_id': source,
					'r.target_entity_id': target,
					'r.description': edge.description,
					'b.entity_id': target,
					'b.name': nameOf(graph, edge.target),
				};
			}),
			{},
		);
	const types = [...new Set(graph.entities.map((e) => e.type))];
	return answered(
		[column('a.entity_type', 'text'), column('n', 'integer')],
		types.map((type) => ({
			'a.entity_type': type,
			n: BigInt(graph.entities.filter((e) => e.type === type).length),
		})),
		{},
	);
}

/** What the answer draws: the nodes its relationships join, and the two passages one that asks where they are found names,
 *  whose relationship is none between the nodes drawn. */
export function askedDrawing(graph: Graph, asked: AskedQuery): Uint8Array {
	const edges = edgesOf(graph, asked);
	const named = new Set(edges.flatMap(({ source, target }) => [source, target]));
	const found = asked.text.includes(':MENTIONS');
	return drawnAnswer(
		{ entities: graph.entities.filter(({ id }) => named.has(id)), edges },
		found || !returns(String.raw`\[`, asked),
		found ? ['Chunk:letter-001/1', 'Chunk:letter-002/2'] : [],
	);
}

export async function askedQuery(
	graph: Graph,
	asked: AskedQuery,
	left: AbortSignal,
): Promise<Answer> {
	const { language, text, offset = 0, limit = 100, answer } = asked;
	if (text === FOREVER)
		await new Promise<void>((resolve) => left.addEventListener('abort', () => resolve()));
	const typo = text.split('\n').findIndex((line) => line.includes('typo'));
	if (typo !== -1)
		return refusal('No field named typo. Valid fields are documents.doc_id, documents.title.', {
			line: typo + 1,
			column: text.split('\n')[typo]!.indexOf('typo') + 1,
			length: 4,
		});
	if (language === 'cypher' && /-(\[\w*\])?->?\(/.test(text))
		return refusal('The engine does not follow this over nodes whose keys are text.');
	if (language === 'cypher') return cypherRows(graph, asked);
	if (text === NONE) return answered([column('doc_id', 'text')], [], {});
	if (text === ITEMS)
		return answered(
			[column('doc_id', 'text'), column('chunk_id', 'integer')],
			[
				{ doc_id: 'letter-001', chunk_id: 1n },
				{ doc_id: 'map-003', chunk_id: 0n },
				{ doc_id: 'letter-009', chunk_id: 0n },
			],
			{},
		);
	if (text === BIG) {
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
