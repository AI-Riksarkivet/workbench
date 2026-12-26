/** A graph's columns off the Arrow tables of an answer. */
import type { Rows } from '@workbench/arrow/rows';
import type { GraphEdges, GraphNodes } from './graph-parts.ts';

export type { GraphEdges, GraphNodes, GraphPart } from './graph-parts.ts';

const texts = (rows: Rows, name: string): string[] => rows.texts(name).map((t) => t ?? '');
const numbers = (rows: Rows, name: string): Float64Array =>
	rows.numbers(name).map((n) => (Number.isNaN(n) ? 0 : n));

/** The nodes of `rows`: `id`, `name` and `type`, and how much each stands for where the column `weight` names is there. */
export function nodesOf(rows: Rows, weight = 'weight'): GraphNodes {
	return {
		length: rows.length,
		id: texts(rows, 'id'),
		name: texts(rows, 'name'),
		type: texts(rows, 'type'),
		...(rows.has(weight) && { weight: numbers(rows, weight) }),
	};
}

/** The relationships of `rows`: `source` and `target`, and of `type`, `description` and `weight` those that are there. */
export function edgesOf(rows: Rows): GraphEdges {
	return {
		length: rows.length,
		source: texts(rows, 'source'),
		target: texts(rows, 'target'),
		...(rows.has('type') && { type: texts(rows, 'type') }),
		...(rows.has('description') && { description: texts(rows, 'description') }),
		...(rows.has('weight') && { weight: numbers(rows, 'weight') }),
	};
}
