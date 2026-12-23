import { describe, expect, it } from 'vitest';
import {
	NO_GRAPH_YET,
	addNode,
	addRelationship,
	changeNode,
	changeRelationship,
	dropNode,
	endColumns,
	nameNode,
	nameProblem,
	nodeOver,
	unfinished,
	type FormTable,
} from './graph-form.ts';

const table = (name: string, fields: Record<string, string>): FormTable => ({
	name,
	primary_key: [],
	fields: Object.entries(fields).map(([field, arrow_type]) => ({
		name: field,
		arrow_type,
		nullable: true,
		vector_dim: null,
		is_blob: false,
		text: arrow_type === 'string',
	})),
});
const TABLES = [
	table('kg_people', { person_id: 'int64', name: 'string', born: 'date32[day]' }),
	table('places', { id: 'string', title: 'string', x: 'double' }),
	table('voyages', { who: 'int64', ship: 'int32', to: 'string' }),
];

describe('a graph as a person states it', () => {
	it('starts a node type from its table, and names what is still to be said until it could be saved', () => {
		const two = addNode(addNode(NO_GRAPH_YET, TABLES), TABLES);
		expect(two.nodes).toMatchObject([
			{ label: 'KgPeople', table: 'kg_people', key: 'person_id', name: 'name' },
			{ label: 'Places', table: 'places', key: 'id', name: 'title' },
		]);
		const joined = addRelationship(two, TABLES);
		expect(joined.relationships).toMatchObject([
			{ type: 'RELATES_TO', table: 'voyages', source: 'KgPeople', target: 'Places' },
		]);
		expect(unfinished(joined)).toEqual([
			'RELATES_TO: the column naming its KgPeople',
			'RELATES_TO: the column naming its Places',
		]);
		const ends = changeRelationship(joined, 0, { source_key: 'who', target_key: 'to' });
		expect(unfinished(ends)).toEqual([]);
		expect(unfinished(changeRelationship(ends, 0, { type: 'sailed to' }))).toEqual([
			'Relationship sailed to: a name of one word',
		]);
		expect(unfinished(NO_GRAPH_YET)).toEqual(['A node type the graph draws']);
	});

	it('takes for a name what the save takes, and calls a node type by one whatever its table is called', () => {
		const taken = ['Ort', 'Frågor_2', '_x', 'e\u0301tape', 'å'.repeat(64)];
		const refused = ['', '2nd', '٢nd', 'm²', 'sailed to', 'a:b', 'å'.repeat(65)];

		expect(taken.filter((name) => nameProblem(name) !== null)).toEqual([]);
		expect(refused.filter((name) => nameProblem(name) === null)).toEqual([]);
		const tables = ['2024_m²_rutor', '²', 'e\u0301tapes'].map((name) =>
			table(name, { id: 'int64' }),
		);
		const graph = tables.reduce((stated) => addNode(stated, tables), NO_GRAPH_YET);
		expect(graph.nodes.map((node) => node.label)).toEqual(['MRutor', 'Node', 'E\u0301tapes']);
	});

	it('offers a relationship’s end only the columns of the type of the key it names', () => {
		const graph = addNode(addNode(NO_GRAPH_YET, TABLES), TABLES);
		expect(endColumns(TABLES, graph, 'voyages', 'KgPeople')).toEqual(['who']);
		expect(endColumns(TABLES, graph, 'voyages', 'Places')).toEqual(['to']);
	});

	it('takes the relationships of a node type along when it is renamed, and away when it is removed', () => {
		const graph = addRelationship(addNode(addNode(NO_GRAPH_YET, TABLES), TABLES), TABLES);
		const renamed = nameNode(graph, 0, 'Person', 'KgPeople');
		expect(renamed.relationships).toMatchObject([{ source: 'Person', target: 'Places' }]);
		expect(dropNode(renamed, 0)).toMatchObject({ nodes: [{ label: 'Places' }], relationships: [] });
	});

	it('keeps each node type’s relationships its own while a name is typed through another’s', () => {
		const graph = addRelationship(addNode(addNode(NO_GRAPH_YET, TABLES), TABLES), TABLES);
		const typed = ['P', 'Place', 'places', 'Places', 'Places2'].map((name, i, all) =>
			all.slice(0, i + 1).reduce((stated, each) => nameNode(stated, 0, each, 'KgPeople'), graph),
		);
		// Another holds `Places`, in whatever case: until the name is its own, the node type is called what it was.
		expect(typed.map(({ relationships: [r] }) => [r?.source, r?.target])).toEqual([
			['P', 'Places'],
			['Place', 'Places'],
			['KgPeople', 'Places'],
			['KgPeople', 'Places'],
			['Places2', 'Places'],
		]);
	});

	it('leaves a node type a passage when it is given another table, whose columns are then to be said', () => {
		const passage = { document: 'to', text: 'to', title: 'to', start: null, end: null };
		const graph = changeNode(addNode(NO_GRAPH_YET, TABLES), 0, { passage });
		const [node] = changeNode(graph, 0, nodeOver('places', TABLES, graph.nodes[0])).nodes;
		expect(node).toMatchObject({
			table: 'places',
			key: 'id',
			passage: { document: '', text: '', title: null, start: null, end: null },
		});
	});
});
