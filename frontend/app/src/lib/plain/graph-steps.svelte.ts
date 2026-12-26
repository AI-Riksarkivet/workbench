/**
 * The reader's steps on the graph a plain table was set up to draw (`GraphState`): its reads are
 * the set-up's own, at the version the page reads the table at. A module, as every state of the dock's panels is.
 */
import { derivedNeighbours, derivedPaths, type DerivedGraph } from '#lib/api/derived.api.ts';
import { writtenVersion } from '#lib/api/reading.ts';
import { GraphState } from '@workbench/graph';
import { plain } from './plain.svelte.ts';

/** The table and the set-up the graph is drawn from now. */
function drawnFrom() {
	const { facts, table, setups } = plain;
	const info = facts && table ? facts.tables[table] : undefined;
	if (!facts || !table || !info || !setups.graph) throw new Error('no graph is set up');
	return { dataset: facts.id, table, version: writtenVersion(info), setup: setups.graph };
}

class PlainSteps extends GraphState {
	#answered: DerivedGraph | null = null;

	/** Draw `graph`, an answer of the set-up's, for a panel of `room`: afresh where it is another than the one drawn. */
	of(graph: DerivedGraph, room: { width: number; height: number }): void {
		if (this.#answered === graph) return;
		this.#answered = graph;
		// It is drawn before its view stands to be measured.
		if (this.measure() === undefined) this.measure = () => room;
		this.open({ nodes: graph.nodes, edges: graph.edges });
	}
}

export const plainSteps = new PlainSteps({
	expand: ({ id, shown, limit }, signal) =>
		derivedNeighbours(drawnFrom(), id, shown, limit, signal),
	paths: ({ from, to }, signal) => derivedPaths({ ...drawnFrom(), from, to }, signal),
});
// What is selected is the node whose rows are listed.
plainSteps.beside = () => {
	const { node, rows } = plain;
	return () => {
		if (plain.node === node) return;
		plain.node = node;
		plain.rows = rows;
	};
};
