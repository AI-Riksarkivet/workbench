import { describe, expect, it } from 'vitest';
import { textSave } from './grid-text.ts';

describe('a correction of an item’s own text', () => {
	it('re-anchors the spans in it to the words they marked, and removes one whose words are gone', () => {
		const read = {
			revision: 4,
			text: 'Anna met Erik in Uppsala.',
			own: {
				id: 'own',
				text: 'Anna met Erik in Uppsala.',
				spans: [
					{ id: 'anna', start: 0, end: 4 },
					{ id: 'erik', start: 9, end: 13 },
					{ id: 'uppsala', start: 17, end: 24 },
				],
			},
		};

		const save = textSave(read, 'Anna Larsson met Erik.');

		expect([save.base_version, save.edits, save.spans, save.deletes]).toEqual([
			4,
			[{ id: 'own', text: 'Anna Larsson met Erik.' }],
			[{ id: 'erik', char_start: 17, char_end: 21 }],
			['uppsala'],
		]);
	});
});
