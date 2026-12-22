import { describe, expect, it } from 'vitest';
import { makeInsertRow } from '@workbench/labeling/annotations-client';

import { expectations, sameGeometry, sameRow, type UndoOp } from './undo-ops.ts';

const box = (x: number) => ({ x, y: 0, w: 10, h: 10, polygon: null });
const drawn = makeInsertRow({ id: 'a', shape_type: 'bbox' });

describe('what an undo or a redo must find on the item', () => {
	it('an undo finds each step’s after side and a redo its before side', () => {
		const op: UndoOp = { kind: 'field', id: 'a', field: 'label', before: 'seal', after: 'stamp' };

		expect(expectations(op, 'undo')).toEqual([
			{ kind: 'field', id: 'a', field: 'label', value: 'stamp' },
		]);
		expect(expectations(op, 'redo')).toEqual([
			{ kind: 'field', id: 'a', field: 'label', value: 'seal' },
		]);
	});

	it('in a group only the first step to touch a row is judged, in the order the steps are applied', () => {
		const op: UndoOp = {
			kind: 'group',
			ops: [
				{ kind: 'geometry', id: 'a', before: box(0), after: box(1) },
				{ kind: 'geometry', id: 'a', before: box(1), after: box(2) },
			],
		};

		expect(expectations(op, 'undo')).toEqual([{ kind: 'geometry', id: 'a', value: box(2) }]);
		expect(expectations(op, 'redo')).toEqual([{ kind: 'geometry', id: 'a', value: box(0) }]);
	});

	it('a row the action draws is judged by its presence when the action changed it after, and whole when taken away first', () => {
		const op: UndoOp = {
			kind: 'group',
			ops: [
				{ kind: 'presence', id: 'a', row: drawn, links: [], present: true },
				{ kind: 'field', id: 'a', field: 'label', before: '', after: 'seal' },
			],
		};

		expect(expectations(op, 'redo')).toEqual([{ kind: 'present', id: 'a', present: false }]);
		expect(expectations(op, 'undo')).toEqual([
			{ kind: 'field', id: 'a', field: 'label', value: 'seal' },
			{ kind: 'present', id: 'a', present: true },
		]);
	});

	it('a shape drawn, or put back by an undo, must read as the step left it to be taken away', () => {
		const draw: UndoOp = { kind: 'presence', id: 'a', row: drawn, links: [], present: true };
		const removal: UndoOp = { ...draw, present: false };

		expect(expectations(draw, 'undo')).toEqual([{ kind: 'row', id: 'a', row: drawn }]);
		expect(expectations(removal, 'redo')).toEqual([{ kind: 'row', id: 'a', row: drawn }]);
		expect(expectations(removal, 'undo')).toEqual([{ kind: 'present', id: 'a', present: false }]);
	});

	it('a link drawn must be there to be undone, and gone to be redone', () => {
		const link = { name: 'caption_of', from_shape: 'a', to_shape: 'b' };
		const op: UndoOp = { kind: 'link', link, created: true };

		expect(expectations(op, 'undo')).toEqual([{ kind: 'link', link, present: true }]);
		expect(expectations(op, 'redo')).toEqual([{ kind: 'link', link, present: false }]);
	});
});

describe('one shape', () => {
	const row = makeInsertRow({
		id: 'a',
		shape_type: 'bbox',
		x: 10,
		width: 20,
		label: 'seal',
		metadata: '{"script":"latin","place":"Åre"}',
	});

	it('is the same shape read back in the annotator’s spelling, whoever saved it last', () => {
		const read = { ...row, metadata: '{"place":"\\u00c5re","script":"latin"}', polygon: [] };

		expect(sameRow(row, read)).toBe(true);
	});

	it('is another once its kind, class, place, time or attributes changed', () => {
		expect(sameRow(row, { ...row, shape_type: 'polygon' })).toBe(false);
		expect(sameRow(row, { ...row, label: 'stamp' })).toBe(false);
		expect(sameRow(row, { ...row, x: 11 })).toBe(false);
		expect(sameRow(row, { ...row, time_start: 3, time_end: 4 })).toBe(false);
		expect(sameRow(row, { ...row, metadata: '{"script":"runic"}' })).toBe(false);
	});
});

describe('one geometry', () => {
	it('is one within what a 32-bit float keeps of a coordinate far across a large picture', () => {
		const far = { x: 19_999.5, y: 13_000.25, w: 10, h: 10, polygon: [] };

		expect(sameGeometry(far, { ...far, x: Math.fround(19_999.5) + 0.002, polygon: null })).toBe(
			true,
		);
		expect(sameGeometry(far, { ...far, x: 19_999.6 })).toBe(false);
		expect(sameGeometry(box(0), { ...box(0), polygon: [0, 0, 1, 1] })).toBe(false);
	});
});
