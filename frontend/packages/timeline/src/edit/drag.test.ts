import { expect, it } from 'vitest';
import { dragged, taken, type DragField } from './drag.ts';

it('an edge dragged past the other leaves what can be taken again, and never makes a shorter one longer', () => {
	const field: DragField = {
		regions: [],
		playhead: 0,
		tolerance: 0,
		duration: 100,
		unit: 0.01,
		least: 2,
	};
	const drag = (start: number, end: number, edge: 'start' | 'end', to: number) =>
		dragged(
			taken({ index: 0, start, end }, edge === 'start' ? start : end, edge, field),
			to,
			field,
		);
	expect(drag(10, 20, 'start', 50)).toMatchObject({ start: 18, end: 20 });
	expect(drag(10, 20, 'end', 5)).toMatchObject({ start: 10, end: 12 });
	expect(drag(10, 11, 'end', 5)).toMatchObject({ start: 10, end: 11 });
});
