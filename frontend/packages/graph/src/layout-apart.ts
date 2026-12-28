import type { EdgeColumns, LaidOut, NodeColumns } from './force-layout.ts';
// Built into this code rather than a file of its own, which could fail to come when a graph is opened.
import LayoutWorker from './layout.worker.ts?worker&inline';

/**
 * `layoutGraph` off the thread that draws: 2,000 nodes and 8,000 edges take about a second, for which the page would
 * answer nothing. The worker is this one graph's and ends with it, so none stands idle between two. Rejects where it
 * cannot run.
 */
export async function layoutApart(
	nodes: NodeColumns,
	edges: EdgeColumns,
	aspect: number | undefined,
): Promise<LaidOut> {
	const worker = new LayoutWorker();
	try {
		return await new Promise((answer, fail) => {
			worker.onmessage = ({ data }: MessageEvent<LaidOut>) => answer(data);
			worker.onerror = (event) => {
				event.preventDefault();
				fail(new Error(event.message || 'the layout stopped'));
			};
			// The columns alone, as plain lists: what else an answer's hold is not the layout's, nor always to be sent.
			worker.postMessage([
				{ length: nodes.length, id: Array.from(nodes.id), type: Array.from(nodes.type) },
				{
					length: edges.length,
					source: Array.from(edges.source),
					target: Array.from(edges.target),
				},
				aspect,
			]);
		});
	} finally {
		worker.terminate();
	}
}
