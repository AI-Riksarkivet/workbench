import { describe, expect, it } from 'vitest';
import type { DatasetSchema, SchemaTable } from '#lib/api/datasets.api.ts';
import { FOLD, planDiagram, type Diagram } from './diagram.ts';

type Role = SchemaTable['roles'][number];
type Connection = DatasetSchema['connections'][number];

const table = (
	name: string,
	role: Role['role'] | null,
	fields: readonly string[],
	extra: Partial<SchemaTable> = {},
): SchemaTable => ({
	name,
	version: 1,
	committed_at: '2026-12-21T09:00:00.000001Z',
	row_count: 10,
	fragments: 1,
	deleted_rows: 0,
	compaction: { target_rows: 1_048_576, deleted_share: 0.1 },
	fields: fields.map((field) => ({
		name: field,
		arrow_type: 'string',
		nullable: true,
		vector_dim: null,
		is_blob: false,
		text: true,
	})),
	fields_cut: 0,
	primary_key: [],
	indexes: [],
	indexes_cut: 0,
	roles: role === null ? [] : [{ role, name: null, columns: {}, suggested: false }],
	...extra,
});

const names = (
	from: string,
	column: string,
	to: string,
	key: string,
	link: Connection['link'] = 'graph',
): Connection => ({
	table: from,
	columns: [column],
	references: to,
	referenced_columns: [key],
	link,
	suggested: false,
});

const many = (n: number): string[] => Array.from({ length: n }, (_, i) => `f${i}`);

/** The demo's page corpus: its documents, chunks and topic tree, and a knowledge graph's four tables. */
const CORPUS = {
	tables: [
		table('chunks', 'items', ['doc_id', ...many(16)]),
		table('documents', 'documents', ['doc_id', ...many(6)]),
		table('kg_chunks', 'passages', ['chunk_id', 'doc_id', ...many(4)]),
		table('kg_entities', 'entities', ['entity_id', ...many(3)]),
		table('kg_mentions', 'mentions', ['source_entity_id', 'target_chunk_id']),
		table('kg_relationships', 'relationships', ['source_entity_id', 'target_entity_id', 'about']),
		table('topics', 'topics', many(3)),
	],
	connections: [
		names('chunks', 'doc_id', 'documents', 'doc_id', 'document'),
		names('kg_relationships', 'source_entity_id', 'kg_entities', 'entity_id'),
		names('kg_relationships', 'target_entity_id', 'kg_entities', 'entity_id'),
		names('kg_mentions', 'source_entity_id', 'kg_entities', 'entity_id'),
		names('kg_mentions', 'target_chunk_id', 'kg_chunks', 'chunk_id'),
		names('kg_chunks', 'doc_id', 'documents', 'doc_id', 'document'),
	],
};

const card = (diagram: Diagram, name: string) => diagram.cards.find((c) => c.table.name === name)!;

/** Whether a segment of a wire runs through a card's inside. */
function throughCard(diagram: Diagram): string[] {
	const found: string[] = [];
	for (const wire of diagram.wires)
		for (const [i, [x1, y1]] of wire.points.slice(0, -1).entries()) {
			const [x2, y2] = wire.points[i + 1]!;
			for (const c of diagram.cards)
				if (
					Math.min(x1, x2) < c.x + c.width - 1 &&
					Math.max(x1, x2) > c.x + 1 &&
					Math.min(y1, y2) < c.y + c.height - 1 &&
					Math.max(y1, y2) > c.y + 1
				)
					found.push(`${wire.connection.table} through ${c.table.name}`);
		}
	return found;
}

describe('the schema diagram’s layout', () => {
	it('puts the documents first, then what names them, then the rest, the graph’s tables in a group of their own under them', () => {
		const diagram = planDiagram(CORPUS, { width: 1100 });
		const columns = [...new Set(diagram.cards.map((c) => c.x))].sort((a, b) => a - b);
		const at = Object.fromEntries(
			diagram.cards.map((c) => [c.table.name, [columns.indexOf(c.x), c.group]]),
		);

		expect(at).toEqual({
			documents: [0, 'main'],
			chunks: [1, 'main'],
			topics: [2, 'main'],
			kg_chunks: [0, 'graph'],
			kg_mentions: [1, 'graph'],
			kg_relationships: [1, 'graph'],
			kg_entities: [2, 'graph'],
		});
		const main = diagram.cards.filter((c) => c.group === 'main');
		expect(
			Math.min(...diagram.cards.filter((c) => c.group === 'graph').map((c) => c.y)),
		).toBeGreaterThan(Math.max(...main.map((c) => c.y + c.height)));
	});

	it('fits the corpus in half a 1600×1000 window, with no card over another and no wire through one', () => {
		const diagram = planDiagram(CORPUS, { width: 660 });

		expect(diagram.width).toBeLessThanOrEqual(660);
		expect(diagram.height).toBeLessThanOrEqual(800);
		for (const [i, a] of diagram.cards.entries())
			for (const b of diagram.cards.slice(i + 1))
				expect(
					a.x < b.x + b.width &&
						b.x < a.x + a.width &&
						a.y < b.y + b.height &&
						b.y < a.y + a.height,
					`${a.table.name} over ${b.table.name}`,
				).toBe(false);
		expect(throughCard(diagram)).toEqual([]);
	});

	it('keeps every card and wire within the width it answers, however much wider the panel is', () => {
		const diagram = planDiagram(CORPUS, { width: 1600 });

		expect(diagram.width).toBeLessThan(1600);
		expect(Math.min(...diagram.cards.map((c) => c.x))).toBeGreaterThan(0);
		expect(Math.max(...diagram.cards.map((c) => c.x + c.width))).toBeLessThan(diagram.width);
		expect(Math.max(...diagram.wires.flatMap((wire) => wire.points.map(([x]) => x)))).toBeLessThan(
			diagram.width,
		);
	});

	it('runs each wire from the row of the field that references to the row of the field it names', () => {
		const diagram = planDiagram(CORPUS, { width: 1100 });
		/** The middle of a field's row as the card draws it: under its 52 px head and 6 px of padding, 22 px a row. */
		const row = (name: string, field: string): number => {
			const { y, fields } = card(diagram, name);
			return y + 58 + 22 * fields.findIndex((f) => f.name === field) + 11;
		};
		const edges = (name: string): number[] => {
			const { x, width } = card(diagram, name);
			return [x, x + width];
		};

		expect(diagram.wires).toHaveLength(6);
		for (const { connection, points } of diagram.wires) {
			const [[x1, y1], [x2, y2]] = [points[0]!, points.at(-1)!];
			expect([y1, y2]).toEqual([
				row(connection.table, connection.columns[0]!),
				row(connection.references, connection.referenced_columns[0]!),
			]);
			expect(edges(connection.table)).toContain(x1);
			expect(edges(connection.references)).toContain(x2);
		}
	});

	it('goes round the cards between two columns that are not beside each other', () => {
		const diagram = planDiagram(
			{
				tables: [
					table('documents', 'documents', ['doc_id']),
					table('chunks', 'items', ['doc_id', 'chunk_id']),
					table('frames', 'frames', ['chunk_id', 'doc_id']),
				],
				connections: [
					names('chunks', 'doc_id', 'documents', 'doc_id', 'document'),
					names('frames', 'chunk_id', 'chunks', 'chunk_id', 'item'),
					names('frames', 'doc_id', 'documents', 'doc_id', 'document'),
				],
			},
			{ width: 900 },
		);

		expect(new Set(diagram.cards.map((c) => c.x)).size).toBe(3);
		expect(diagram.wires).toHaveLength(3);
		expect(throughCard(diagram)).toEqual([]);
	});

	it('folds a wide table past twelve fields, keeping its key, its references and what a role names, and unfolds it whole', () => {
		const wide = table('wide', 'items', [...many(20), 'media', 'doc_id'], {
			roles: [{ role: 'items', name: null, columns: { body: ['media'] }, suggested: false }],
			primary_key: ['f19'],
		});
		const schema = {
			tables: [table('documents', 'documents', ['doc_id']), wide],
			connections: [names('wide', 'doc_id', 'documents', 'doc_id', 'document')],
		};

		const folded = card(planDiagram(schema, { width: 900 }), 'wide');
		const whole = card(planDiagram(schema, { width: 900, unfolded: new Set(['wide']) }), 'wide');

		expect(folded.fields.map((f) => f.name)).toEqual([...many(9), 'f19', 'media', 'doc_id']);
		expect([folded.fields.length, folded.folded]).toEqual([FOLD, 10]);
		expect([whole.fields.length, whole.folded]).toEqual([22, 0]);
		expect(whole.height).toBeGreaterThan(folded.height);
	});

	it('lists the tables with neither a role nor a connection beside those it draws, and draws them where nothing else is', () => {
		const notes = table('notes', null, ['line']);
		const some = planDiagram(
			{ tables: [table('pages', 'items', ['a']), notes], connections: [] },
			{ width: 900 },
		);
		const none = planDiagram(
			{ tables: [notes, table('drafts', null, ['line'])], connections: [] },
			{ width: 900 },
		);

		expect([some.cards.map((c) => c.table.name), some.listed.map((t) => t.name)]).toEqual([
			['pages'],
			['notes'],
		]);
		expect([none.cards.map((c) => c.table.name), none.listed]).toEqual([['drafts', 'notes'], []]);
	});
});
