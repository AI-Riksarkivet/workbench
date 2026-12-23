/** What the graph a dataset's description states is made of, as its panel words and colours it. Pure. */
import type { GraphDecl, GraphNodesDecl } from '@workbench/explorer-api/descriptor';

/** The node types a graph draws: every one but its passages, which locate the others. */
export const drawnTypes = (graph: GraphDecl | null): GraphNodesDecl[] =>
	graph?.nodes.filter((node) => node.passage === null) ?? [];

/** What the drawn node types are called, in the order the description states them. */
export const drawnLabels = (graph: GraphDecl | null): string[] =>
	drawnTypes(graph).map((node) => node.label);

/** The drawn node types whose rows say no type of their own: a node of one is of the type its label names. */
export const labelTypes = (graph: GraphDecl | null): string[] =>
	drawnTypes(graph)
		.filter((node) => node.type === null)
		.map((node) => node.label);
