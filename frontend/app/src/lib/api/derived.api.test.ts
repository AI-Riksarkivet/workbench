import { afterEach, expect, it, vi } from 'vitest';
import { answerBytes, part, tableOf } from '../../../e2e/arrow-answer.ts';
import { derivedGraph, derivedNeighbours } from './derived.api.ts';
import { setServices } from './services.ts';

setServices({ annotator: '/api/annotator', viewer: '/api/viewer', search: '/api/search' });

afterEach(() => vi.unstubAllGlobals());

const ARGS = {
	dataset: 'archive~field$survey',
	table: 'observations',
	version: '1@2026-12-01T00:00:00Z',
};
const SETUP = { shape: 'edges', source: 'from', target: 'to' } as const;

/** Kalmar as the viewer answers it: 27 rows name it, and the edges drawn weigh 30 on it. */
function answerKalmar(): void {
	const node = { id: 's:Kalmar', name: 'Kalmar', type: '', mentions: 30n, rows: 27n, first: 1n };
	const diagnostics = {
		extent: { total: 27, read: 27, sampled: false, cut: null },
		nodes: 1,
		edges: 0,
		null_rows: 0,
		dropped_weights: 0,
		self_loops: 0,
		unmatched_targets: 0,
		mixed_types: false,
		clipped_keys: 0,
		cut_nodes: 0,
		cut_edges: 0,
	};
	const nodes = tableOf([node], {
		metadata: { diagnostics: JSON.stringify(diagnostics), more: '0' },
	});
	const edges = tableOf([{ source: 's:Kalmar', target: 's:Kalmar', description: '', weight: 3 }]);
	const body = answerBytes(part(nodes, 'nodes'), part(edges, 'edges'));
	vi.stubGlobal('fetch', async () => new Response(new Blob([new Uint8Array(body)])));
}

it.each([
	['the rows that name it, where no column weighs them', SETUP, 27],
	['what the picked column weighs on it', { ...SETUP, weight: 'tons' }, 30],
])('a set-up graph’s node counts %s, drawn or grown', async (_what, setup, stands) => {
	answerKalmar();

	const drawn = await derivedGraph({ ...ARGS, setup });
	const grown = await derivedNeighbours({ ...ARGS, setup }, 's:Visby', [], 5, AbortSignal.any([]));

	expect([drawn.nodes, grown.part.nodes].map((nodes) => Array.from(nodes.weight!))).toEqual([
		[stands],
		[stands],
	]);
});
