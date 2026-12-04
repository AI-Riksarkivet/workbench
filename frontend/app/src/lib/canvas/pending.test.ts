import { describe, expect, it } from 'vitest';

import { rebased, type PendingEdits, type Standing } from './pending.ts';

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
			},
			gone: 2,
		});
	});
});
