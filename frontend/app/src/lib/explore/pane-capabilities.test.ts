/**
 * Which panes a corpus may show.
 *
 * The reported defect: viewing a still IMAGE showed a time scrubber, a Transcript tab and a Speakers
 * tab. The media ELEMENT was already chosen from the declared kind — an image corpus correctly got an
 * `<img>` — but the chrome around it sat inside `{#if !isFullscreen}` and nothing else, so every
 * corpus got the whole audio/video apparatus whether or not a word of it applied.
 *
 * The gates use the capability names the SERVICE reads (`transcripts.py` looks up `alignments`,
 * `diarization.py` looks up `diarization`), so a declaration cannot mean one thing to the UI and
 * another to the endpoint behind it.
 */

import { DatasetDescriptorSchema, DatasetView } from '@workbench/explorer-api/descriptor';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import {
	itemsHaveMedia,
	panelGates,
	plainGates,
	panesFor,
	plainPanes,
	shownTab,
	type PanelGates,
	type ViewerCapabilities,
} from './pane-capabilities.ts';

const view = (isPlayable: boolean, capabilities: string[] = []): ViewerCapabilities => ({
	isPlayable,
	hasCapability: (name) => capabilities.includes(name),
});

const IMAGE_CORPUS = view(false);
const AV_CORPUS = view(true, ['alignments', 'diarization']);

describe('what an IMAGE corpus offers', () => {
	it('offers no timeline, no transcript and no speakers', () => {
		// The reported bug, stated directly.
		expect(panesFor(IMAGE_CORPUS)).toEqual({
			timeline: false,
			transcript: false,
			speakers: false,
			tabs: false,
		});
	});

	it('shows NO sync body at all rather than an empty one', () => {
		// An empty panel reads as a failed load; absence reads as "not applicable".
		expect(shownTab('transcript', panesFor(IMAGE_CORPUS))).toBeNull();
	});
});

describe('the gates are independent', () => {
	it('a time axis alone does not conjure a transcript', () => {
		// A video corpus with no alignment table: scrubbing is meaningful, karaoke is not.
		const panes = panesFor(view(true));

		expect(panes.timeline).toBe(true);
		expect(panes.transcript).toBe(false);
		expect(panes.speakers).toBe(false);
		expect(panes.tabs).toBe(false);
	});

	it('alignments without diarization offers Transcript only', () => {
		const panes = panesFor(view(true, ['alignments']));

		expect([panes.transcript, panes.speakers]).toEqual([true, false]);
		expect(panes.tabs).toBe(true);
	});

	it('diarization without alignments offers Speakers only', () => {
		const panes = panesFor(view(true, ['diarization']));

		expect([panes.transcript, panes.speakers]).toEqual([false, true]);
		expect(panes.tabs).toBe(true);
	});

	it('a fully-declared corpus offers everything', () => {
		expect(panesFor(AV_CORPUS)).toEqual({
			timeline: true,
			transcript: true,
			speakers: true,
			tabs: true,
		});
	});
});

describe('before a descriptor exists', () => {
	it('offers nothing rather than everything', () => {
		expect(panesFor(null)).toEqual({
			timeline: false,
			transcript: false,
			speakers: false,
			tabs: false,
		});
	});
});

describe('which tab is actually shown', () => {
	it('honours the pick when the corpus supports it', () => {
		expect(shownTab('speakers', panesFor(AV_CORPUS))).toBe('speakers');
		expect(shownTab('transcript', panesFor(AV_CORPUS))).toBe('transcript');
	});

	it('falls back when the pick is unavailable HERE', () => {
		// Someone on Speakers switches to a corpus with only alignments. The pick is untouched — this
		// is derived, not a corrected `tab` — so switching back restores it.
		expect(shownTab('speakers', panesFor(view(true, ['alignments'])))).toBe('transcript');
		expect(shownTab('transcript', panesFor(view(true, ['diarization'])))).toBe('speakers');
	});
});

describe('what a table with no descriptor offers', () => {
	const column = (name: string, kind: string, text_search = false, similar = false) => ({
		name,
		kind,
		text_search,
		similar,
	});

	it('searches and ranks only where the table carries the index', () => {
		const panes = plainPanes(
			[column('note', 'text', true), column('embedding', 'vector', false, true)],
			null,
		);
		expect([panes.search, panes.similar]).toEqual([{ column: 'note' }, { column: 'embedding' }]);
	});

	it('says why a column of the kind is not enough, and why there is none', () => {
		const panes = plainPanes([column('note', 'text'), column('n', 'integer')], 'read-only source');
		expect(panes).toEqual({
			search: { why: 'no text column of this table carries a full-text index' },
			similar: { why: 'this table has no vector column' },
			send: 'read-only source',
		});
	});

	it('says that a column of the table’s own stands under the name Lance gives what it ranks by', () => {
		const own = plainPanes(
			[column('note', 'text'), column('_score', 'text'), column('embedding', 'vector')],
			null,
		);
		expect([own.search, own.similar]).toEqual([
			{
				why: 'this table has a column of its own called _score, the name Lance gives what it ranks rows by',
			},
			{ why: 'no vector column of this table carries a vector index' },
		]);
	});
});

// ── the dock's panels, gated on what the dataset declares, asserted against real descriptors parsed by the
// real schema ──

/** The minimum a descriptor must carry; everything conditional is added per test. */
function descriptor(extra: Record<string, unknown> = {}): unknown {
	return {
		id: 'corpus',
		tables: {
			items: {
				name: 'items',
				row_count: 1,
				version: 1,
				columns: [{ name: 'item_id', arrow_type: 'string', nullable: false }],
				indexes: [],
			},
		},
		declared: {
			identity: { key_fields: ['item_id'], doc_key: 'item_id', doc_key_pattern: '.*' },
			document: { table: 'items', media_blob: 'blob', mime: 'mime' },
			time: null,
			display: { title: ['label'], body: 'caption', caption: null, metadata: [] },
			search: {
				row_table: 'items',
				fts: { table: 'items', column: 'caption' },
				vectors: {},
				filterable: [],
				rerank: false,
			},
			atlas: [],
			capabilities: {},
			...extra,
		},
	};
}

const stamped = (
	extra: Record<string, unknown> = {},
	unreadable: Record<string, string> = {},
): DatasetView =>
	new DatasetView(
		v.parse(DatasetDescriptorSchema, { ...(descriptor(extra) as object), unreadable }),
	);

const ATLAS_SPACE = {
	name: 'text',
	x: 'atlas_x',
	y: 'atlas_y',
	cluster: 'atlas_cluster',
	table: 'items',
	channels: [],
};

/** A graph over the one table every dataset here holds, and a relationship over one none does. */
const GRAPH = { nodes: [{ label: 'Item', table: 'items', key: 'id' }], relationships: [] };
const VOYAGES = {
	type: 'SAILED_TO',
	source: 'Item',
	target: 'Item',
	source_key: 'a',
	target_key: 'b',
};

type ViewPanel = 'atlas' | 'graph' | 'tree';
const VIEW_PANELS: readonly ViewPanel[] = ['atlas', 'graph', 'tree'];

const openable = (gates: PanelGates): ViewPanel[] => VIEW_PANELS.filter((p) => gates[p] === null);

const why = (gates: PanelGates, panel: ViewPanel): string | null => gates[panel];

describe('the view panels follow what the dataset declares', () => {
	it('feeds the results and the inspector always, and no view panel on a dataset that declares nothing', () => {
		const gates = panelGates(stamped());
		expect(gates.neighbours).toMatch(/declares no vectors/);
		expect([gates.results, gates.player, gates.row]).toEqual([null, null, null]);
		expect(openable(gates)).toEqual([]);
	});

	it('lists neighbours by the vectors a search declares, or by those sampling does', () => {
		const vectors = { semantic: { table: 'items', column: 'v', dim: 2, query_encoder: 'text' } };
		const bySearch = stamped({ search: { row_table: 'items', vectors } });
		const bySampling = stamped({ sampling: { embeddings: { table: 'items', column: 'v' } } });
		expect(panelGates(bySearch).neighbours).toBeNull();
		expect(panelGates(bySampling).neighbours).toBeNull();
	});

	it('opens each view by its own declaration, and a capability for something else opens none', () => {
		expect(openable(panelGates(stamped({ atlas: [ATLAS_SPACE] })))).toEqual(['atlas']);
		expect(openable(panelGates(stamped({ graph: GRAPH })))).toEqual(['graph']);
		expect(openable(panelGates(stamped({ capabilities: { topics: 'topics.tree' } })))).toEqual([
			'tree',
		]);
		expect(openable(panelGates(stamped({ capabilities: { frames: 'chunks.image' } })))).toEqual([]);
	});

	it('offers a query on any dataset, a plain table’s too, until none of its tables could be opened', () => {
		expect(panelGates(stamped(), { tables: 1 }).query).toBeNull();
		expect(panelGates(stamped(), { tables: 0 }).query).toBe(
			'none of this dataset’s tables could be opened',
		);
	});

	it('a closed view says why, about the dataset; an open one carries no reason', () => {
		const closed = panelGates(stamped());
		expect(why(closed, 'graph')).toMatch(/dataset declares no knowledge graph/);
		expect(why(closed, 'tree')).toMatch(/topic/);
		expect(why(closed, 'atlas')).toBe(
			'this dataset’s description names no x and y columns for an atlas',
		);
		expect(why(panelGates(stamped({ graph: GRAPH })), 'graph')).toBeNull();
		for (const table of ['voyages', 'constructor']) {
			const absent = stamped({ graph: { ...GRAPH, relationships: [{ ...VOYAGES, table }] } });
			expect(why(panelGates(absent), 'graph')).toBe(
				`its knowledge graph is read from ${table}, which this dataset does not hold`,
			);
		}
	});

	it('a table of the graph the reader is refused is not one the dataset lacks: it is named with the refusal', () => {
		const relationships = ['voyages', 'crews', 'ports'].map((table, i) => ({
			...VOYAGES,
			type: `T${i}`,
			table,
		}));
		const refused = { crews: 'the catalog lists it, but does not let you read its rows' };
		expect(why(panelGates(stamped({ graph: { ...GRAPH, relationships } }, refused)), 'graph')).toBe(
			`its knowledge graph is read from voyages, ports, which this dataset does not hold; and from crews: ${refused.crews}`,
		);
	});

	it('while the descriptor is read, every view is closed as loading', () => {
		const entries = panelGates(null);
		expect(openable(entries)).toEqual([]);
		expect(why(entries, 'graph')).toMatch(/still being read/);
	});
});

describe('the atlas follows the table in view', () => {
	const spaceOn = (table: string) => ({ ...ATLAS_SPACE, table });

	it('opens when a space is bound to that table, or to any table when none is chosen', () => {
		expect(
			openable(panelGates(stamped({ atlas: [spaceOn('pages')] }), { rowTable: 'pages' })),
		).toContain('atlas');
		expect(
			openable(panelGates(stamped({ atlas: [spaceOn('pages')] }), { rowTable: null })),
		).toContain('atlas');
	});

	it('closes, naming the table, when every space belongs to another table', () => {
		const entries = panelGates(stamped({ atlas: [spaceOn('pages')] }), { rowTable: 'lines' });
		expect(openable(entries)).not.toContain('atlas');
		expect(why(entries, 'atlas')).toBe(
			'this dataset’s description names no x and y columns for an atlas of the table in view',
		);
	});

	it('leaves the graph and the tree to the dataset: capabilities are declared once per dataset', () => {
		const declared = stamped({ capabilities: { topics: 'topics.tree' }, graph: GRAPH });
		expect(openable(panelGates(declared, { rowTable: 'pages' }))).toEqual(['graph', 'tree']);
	});
});

describe('a dataset shown as a plain table', () => {
	const col = (name: string, arrow_type: string, vector_dim: number | null = null) => ({
		name,
		arrow_type,
		vector_dim,
	});

	it('offers each view its columns could feed, from its Arrow types', () => {
		const gates = panelGates(null, {
			plain: true,
			columns: [
				col('id', 'int64'),
				col('parent', 'int64'),
				// Named by its Arrow type alone, as a source with no vector dimension in its facts names it.
				col('embedding', 'fixed_size_list<item: float>[16]'),
			],
		});
		expect(openable(gates)).toEqual(['atlas', 'graph', 'tree']);
		expect(plainGates([col('east', 'double'), col('north', 'float')]).atlas).toBeNull();
		// A vector placed by its type alone: no two numeric columns stand in for it.
		expect(
			plainGates([col('name', 'string'), col('v', 'fixed_size_list<item: halffloat>[8]')]).atlas,
		).toBeNull();
		// A vector wider than the viewer projects is no placement: the viewer would refuse it.
		expect(
			plainGates([col('name', 'string'), col('v', 'fixed_size_list<item: float>[16]')], {
				vector_max_dim: 8,
			}).atlas,
		).toMatch(/has neither/);
	});

	it('says why a view its columns could not feed is closed', () => {
		const gates = panelGates(null, {
			plain: true,
			columns: [col('n', 'int64'), col('when', 'timestamp[us]')],
		});
		// Its rows and one of them are shown; nothing says what of them a player would play.
		expect([gates.results, gates.row]).toEqual([null, null]);
		expect(gates.player).toMatch(/Row shows a row’s own pictures and sound/);
		expect(gates.atlas).toBe(
			'a point is placed by two numeric columns or one vector column, and this table has one numeric column',
		);
		expect(gates.graph).toMatch(/fewer than two/);
		expect(gates.tree).toMatch(/has neither/);
	});
});

describe('whether a dataset’s items have media', () => {
	it('is decided by what the descriptor declares: document media or frames', () => {
		const declares = (
			mediaKind: 'image' | 'audio' | 'video' | 'none',
			capabilities: string[] = [],
		) => ({
			mediaKind,
			hasCapability: (name: string) => capabilities.includes(name),
		});
		expect(itemsHaveMedia(declares('image'))).toBe(true);
		expect(itemsHaveMedia(declares('audio'))).toBe(true);
		expect(itemsHaveMedia(declares('none'))).toBe(false);
		expect(itemsHaveMedia(declares('none', ['frames']))).toBe(true);
		expect(itemsHaveMedia(declares('none', ['diarization']))).toBe(false);
	});
});
