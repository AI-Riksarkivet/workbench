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
	nothingListed,
	panelGates,
	sendGate,
	plainGates,
	panesFor,
	plainPanes,
	shownTab,
	type PanelGates,
	type ViewerCapabilities,
} from './pane-capabilities.ts';

const view = (
	isPlayable: boolean,
	capabilities: string[] = [],
	lost: Record<string, string> = {},
): ViewerCapabilities => ({
	isPlayable,
	hasCapability: (name) => capabilities.includes(name),
	whyWithout: (role) => lost[role] ?? null,
});
const NONE_LOST = { transcript: null, speakers: null };

const IMAGE_CORPUS = view(false);
const AV_CORPUS = view(true, ['alignments', 'diarization']);

describe('what an IMAGE corpus offers', () => {
	it('offers no timeline, no transcript and no speakers', () => {
		// The reported bug, stated directly.
		expect(panesFor(IMAGE_CORPUS)).toEqual({
			timeline: false,
			transcript: false,
			speakers: false,
			lost: NONE_LOST,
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
	});

	it('alignments without diarization offers Transcript only', () => {
		const panes = panesFor(view(true, ['alignments']));

		expect([panes.transcript, panes.speakers]).toEqual([true, false]);
	});

	it('diarization without alignments offers Speakers only', () => {
		const panes = panesFor(view(true, ['diarization']));

		expect([panes.transcript, panes.speakers]).toEqual([false, true]);
	});

	it('a view whose part of the description could not be used says why, and the other is shown', () => {
		const why = 'the speaker turns are read from turns, which is not in this dataset';
		const panes = panesFor(view(true, ['alignments'], { diarization: why }));

		expect([panes.speakers, panes.lost]).toEqual([false, { transcript: null, speakers: why }]);
		expect(shownTab('speakers', panes)).toBe('transcript');
	});

	it('a fully-declared corpus offers everything', () => {
		expect(panesFor(AV_CORPUS)).toEqual({
			timeline: true,
			transcript: true,
			speakers: true,
			lost: NONE_LOST,
		});
	});
});

describe('before a descriptor exists', () => {
	it('offers nothing rather than everything', () => {
		expect(panesFor(null)).toEqual({
			timeline: false,
			transcript: false,
			speakers: false,
			lost: NONE_LOST,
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

/** `left_out`: the roles its tables do not hold, each with why, as the viewer says them. */
const stamped = (
	extra: Record<string, unknown> = {},
	left_out: Record<string, string> = {},
): DatasetView =>
	new DatasetView(v.parse(DatasetDescriptorSchema, { ...(descriptor(extra) as object), left_out }));

const ATLAS_SPACE = {
	name: 'text',
	x: 'atlas_x',
	y: 'atlas_y',
	cluster: 'atlas_cluster',
	table: 'items',
	channels: [],
};

/** A graph over the one table every dataset here holds. */
const GRAPH = { nodes: [{ label: 'Item', table: 'items', key: 'id' }], relationships: [] };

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
	});

	it('a panel whose part of the description could not be used says why, never that nothing declares it', () => {
		const lost = {
			graph: 'the name of Ship, the column name, is not in ships',
			topics: 'the topic tree, the column tree, holds text, not JSON',
			'atlas.map': 'the atlas "map" is read from points, which is not in this dataset',
			'search.atlas_x': 'the x column of the atlas, east, is not in items',
			'vectors.items.v': 'the vectors, the column v, are not in items',
			embeddings: 'items are compared by the column v, which holds text, not vectors',
			'search.title': 'the title, the column name, is not in items',
		};
		const gates = panelGates(stamped({}, lost));
		expect([gates.graph, gates.tree]).toEqual([lost.graph, lost.topics]);
		expect(gates.atlas).toBe(`${lost['atlas.map']}; its x column, east, is not in items`);
		expect(gates.neighbours).toBe(`${lost['vectors.items.v']}; ${lost.embeddings}`);

		// What still stands of a panel's part keeps it open.
		const held = stamped(
			{ atlas: [ATLAS_SPACE], sampling: { embeddings: { table: 'items', column: 'w' } } },
			lost,
		);
		expect([panelGates(held).atlas, panelGates(held).neighbours]).toEqual([null, null]);
	});

	it('says what the reader does first to list items, or once why none can be', () => {
		const vectors = { semantic: { table: 'items', column: 'v', dim: 2, query_encoder: 'text' } };
		const search = { row_table: 'items', vectors };
		const none = { row_table: 'items', fts: null, vectors: {} };
		const lost = {
			'search.fts': 'the searched text, the column text, is not in items',
			'search.body': 'the body text, the column text, is not in items',
			'search.atlas_x': 'the x column of the atlas, east, is not in items',
		};
		expect([
			nothingListed(stamped({ search, atlas: [ATLAS_SPACE] })),
			nothingListed(stamped({ search }, lost)),
			nothingListed(stamped({ search: none, atlas: [ATLAS_SPACE] }, lost)),
			nothingListed(stamped({ search: none }, lost)),
		]).toEqual([
			'Search, or select a region of the atlas, then send what is listed to a project.',
			'Search, then send what is listed to a project.',
			'Select a region of the atlas, then send what is listed to a project.',
			`None of its items can be listed to send: ${lost['search.fts']}; ${lost['search.atlas_x']}.`,
		]);
	});

	it('sends no texts whose text is left out, and any other items all the same', () => {
		const left_out = { 'search.body': 'the body text, the column text, is not in items' };
		const facts = { stamped: true, read_only: null, left_out };
		expect(sendGate(facts, true)).toBe(
			`These items have no text to label: ${left_out['search.body']}.`,
		);
		expect([sendGate(facts), sendGate({ ...facts, left_out: {} }, true)]).toEqual([null, null]);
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
		expect(gates.player).toMatch(/Values shows a row’s own pictures and sound/);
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
