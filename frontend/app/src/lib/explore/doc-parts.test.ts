import { describe, expect, it } from 'vitest';
import { partIndexOf, partShown } from './doc-parts.ts';

const view = { keyFields: ['doc_id', 'speech_id', 'chunk_id'], docKeyField: 'doc_id' };
const parts = [
	{ speech_id: 0, chunk_id: 0 },
	{ speech_id: 0, chunk_id: 1 },
	{ speech_id: 1, chunk_id: 0 },
];

describe('partIndexOf', () => {
	it('finds the part by the keys after the document key, whatever their type on the wire', () => {
		expect(partIndexOf(view, parts, { doc_id: 'd', speech_id: 1, chunk_id: 0 })).toBe(2);
		expect(partIndexOf(view, parts, { doc_id: 'd', speech_id: '0', chunk_id: '1' })).toBe(1);
	});
	it('is -1 for a row its document does not list', () => {
		expect(partIndexOf(view, parts, { doc_id: 'd', speech_id: 7, chunk_id: 0 })).toBe(-1);
	});
	it('is -1 when the document key is the only key: a document has no parts to tell apart', () => {
		expect(
			partIndexOf({ keyFields: ['doc_id'], docKeyField: 'doc_id' }, parts, { doc_id: 'd' }),
		).toBe(-1);
	});
});

it("shows another page as a row of the default search's table, and the item's own as the search that listed it", () => {
	const searched = { ...view, searchTable: () => ({ name: 'pages' }) };
	const opened = { doc_id: 'd', speech_id: 0, chunk_id: 1, _table: 'captions' };
	expect([1, 2, -1].map((page) => partShown(searched, parts, opened, page))).toEqual([
		opened,
		{ ...opened, ...parts[2], _table: 'pages' },
		opened,
	]);
});
