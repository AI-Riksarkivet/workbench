import { describe, expect, it } from 'vitest';

import { rebased, savePayloadOf, type PendingEdits, type Standing } from './pending.ts';

/** The rows as read again: `drawn` and `kept` are there, `removed` is not. */
const NOW: Standing = {
	has: (id) => id === 'drawn' || id === 'kept',
	field: (id, field) => (id === 'kept' && field === 'label' ? 'seal' : ''),
	geometry: (id) => (id === 'kept' ? { x: 10, y: 10, w: 5, h: 5, polygon: null } : null),
	span: () => null,
	time: () => null,
};

describe('unsaved edits put on work that moved', () => {
	it('drops what the rows already hold, keeps what they do not, and counts the shapes that took edits with them', () => {
		const mine: PendingEdits = {
			inserts: [{ id: 'drawn' }, { id: 'new' }],
			deletes: ['removed', 'kept'],
			fields: [
				{ id: 'kept', field: 'label', value: 'seal' },
				{ id: 'kept', field: 'text', value: 'Harbour' },
				{ id: 'new', field: 'label', value: 'stamp' },
				{ id: 'gone-1', field: 'label', value: 'seal' },
			],
			geometry: [
				{ id: 'kept', geo: { x: 10, y: 10, w: 5, h: 5, polygon: [] } },
				{ id: 'drawn', geo: { x: 1, y: 2, w: 3, h: 4, polygon: null } },
				{ id: 'gone-1', geo: { x: 0, y: 0, w: 1, h: 1, polygon: null } },
				{ id: 'removed', geo: { x: 0, y: 0, w: 1, h: 1, polygon: null } },
			],
			spans: [{ id: 'gone-2', char_start: 0, char_end: 4 }],
			times: [],
			links: { added: [{ name: 'of', from_shape: 'new', to_shape: 'kept' }], removed: [] },
		};

		expect(rebased(mine, NOW)).toEqual({
			edits: {
				inserts: [{ id: 'new' }],
				deletes: ['kept'],
				fields: [
					{ id: 'kept', field: 'text', value: 'Harbour' },
					{ id: 'new', field: 'label', value: 'stamp' },
				],
				geometry: [{ id: 'drawn', geo: { x: 1, y: 2, w: 3, h: 4, polygon: null } }],
				spans: [],
				times: [],
				links: { added: [{ name: 'of', from_shape: 'new', to_shape: 'kept' }], removed: [] },
			},
			gone: 2,
		});
	});

	it('keeps the removal of a shape drawn and removed since the last save, so it does not come back', () => {
		const mine: PendingEdits = {
			inserts: [{ id: 'new' }],
			deletes: ['new'],
			fields: [],
			geometry: [],
			spans: [],
			times: [],
			links: { added: [], removed: [] },
		};

		expect(rebased(mine, NOW).edits).toMatchObject({ inserts: [{ id: 'new' }], deletes: ['new'] });
	});

	it('finds attributes landed when the rows hold them in the annotator’s own spelling', () => {
		const held: Standing = {
			...NOW,
			field: (id, field) =>
				id === 'kept' && field === 'metadata'
					? '{"damaged":"true","place":"V\\u00e4ster\\u00e5s","script":"latin"}'
					: '',
		};
		const mine: PendingEdits = {
			inserts: [],
			deletes: [],
			fields: [
				{
					id: 'kept',
					field: 'metadata',
					value: '{"script":"latin","place":"Västerås","damaged":"true"}',
				},
			],
			geometry: [],
			spans: [],
			times: [],
			links: { added: [], removed: [] },
		};

		expect(rebased(mine, held).edits.fields).toEqual([]);
	});
});

describe('the save that lands unsaved edits', () => {
	it('sends a drawn shape as one insert carrying its edits, and every other edit by its shape’s id', () => {
		const edits: PendingEdits = {
			inserts: [{ id: 'new', shape_type: 'bbox', label: '' }],
			deletes: ['old'],
			fields: [
				{ id: 'new', field: 'label', value: 'seal' },
				{ id: 'kept', field: 'label', value: 'stamp' },
				{ id: 'kept', field: 'text', value: 'Harbour' },
			],
			geometry: [
				{ id: 'new', geo: { x: 1, y: 2, w: 3, h: 4, polygon: null } },
				{ id: 'kept', geo: { x: 5, y: 6, w: 7, h: 8, polygon: [1, 2] } },
			],
			spans: [],
			times: [{ id: 'kept', time_start: 3, time_end: 9 }],
			links: { added: [], removed: [] },
		};
		const links = [{ name: 'of', from_shape: 'new', to_shape: 'kept' }];

		const payload = savePayloadOf(edits, links, 7);

		expect(payload.inserts).toMatchObject([
			{ id: 'new', label: 'seal', x: 1, width: 3, polygon: [] },
		]);
		expect(payload.edits).toEqual([{ id: 'kept', label: 'stamp', text: 'Harbour' }]);
		expect(payload.geometry).toEqual([
			{ id: 'kept', x: 5, y: 6, width: 7, height: 8, polygon: [1, 2] },
		]);
		expect(payload.temporal).toEqual([{ id: 'kept', time_start: 3, time_end: 9 }]);
		expect(payload.deletes).toEqual(['old']);
		expect(payload.links).toEqual(links);
		expect(payload.base_version).toBe(7);
	});
});
