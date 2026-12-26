/**
 * What a graph drawn here does with its nodes: it lists the rows they are of. The words for it, one act each, as
 * `@workbench/graph` takes them.
 */
import type { GraphGroupAct } from '@workbench/graph';

type ListRows = GraphGroupAct['run'];

/** What picking a node does. */
export const PICKS = 'Select it, and list its rows';

/** The rows of the node a graph is narrowed to and its neighbours. */
export const rowsOf = (run: ListRows): GraphGroupAct => ({
	label: 'List rows',
	title: (what) => `List the rows of ${what}`,
	run,
});

/** The rows of the nodes listed in a node's detail, called `what` where they are listed. */
export const theirRows = (what: string, run: ListRows): GraphGroupAct => ({
	label: 'List their rows',
	title: () => 'List the rows of those named here',
	run: (ids) => run(ids, what),
});
