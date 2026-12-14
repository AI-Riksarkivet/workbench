/**
 * The insert wire carries the active-learning scores — and defaults them HONESTLY.
 *
 * `InsertRow` grew `confidence`/`uncertainty` when the assist path stopped dropping the scores the
 * service already sent (the review queue ranks by them; for a while every prediction landed
 * unrankable). The factory's defaults are the load-bearing half: a HUMAN row must carry null —
 * "no model score" — never an invented number that would shuffle it into the model-ranked half of
 * the queue, and a prediction's stated scores must pass through untouched.
 */

import { describe, expect, it } from 'vitest';
import {
	buildSavePayload,
	canonicalMetadata,
	makeInsertRow,
	payloadIsEmpty,
	sameFieldValue,
} from './annotations-client.js';

describe('insert-row scores', () => {
	it('a human-drawn row defaults BOTH scores to null, not to a number', () => {
		const row = makeInsertRow({ shape_type: 'bbox' });

		expect(row.confidence).toBeNull();
		expect(row.uncertainty).toBeNull();
		expect(row.status).toBe('accepted');
		expect(row.source).toBe('human');
	});

	it('a prediction keeps the scores its producer stated', () => {
		const row = makeInsertRow({
			shape_type: 'polygon',
			status: 'prediction',
			source: 'model:sam-click',
			confidence: 0.85,
			uncertainty: 0.3,
		});

		expect(row.confidence).toBe(0.85);
		expect(row.uncertainty).toBe(0.3);
	});

	it('the save payload passes inserts through UNTOUCHED — scores included', () => {
		const insert = makeInsertRow({ shape_type: 'bbox', confidence: 0.7, uncertainty: 0.45 });
		const payload = buildSavePayload({
			overrides: new Map(),
			geoEdits: new Map(),
			temporalEdits: new Map(),
			inserts: [insert],
			deletes: [],
			version: 3,
			resolveId: () => null,
			saved: () => true,
			own: () => null,
		});

		expect(payload.inserts).toEqual([insert]);
	});
});

/**
 * The save names only what changed since the last save, and only rows the server can take it on: a row drawn since then
 * travels as one insert carrying everything pending on it, and a row drawn and then undone or deleted sends nothing.
 * The server refuses an edit of a row that is not the task's (404), so a stray one halts autosave.
 */
describe('the save diff', () => {
	// Two rows read from the server (0, 1), then rows drawn since (2 onward).
	const SAVED = ['saved-0', 'saved-1'];
	const own: Record<string, string> = { '0:label': 'figure', '1:label': 'caption' };
	const payload = (
		args: Partial<Parameters<typeof buildSavePayload>[0]> & {
			drawn?: string[];
		},
	) => {
		const ids = [...SAVED, ...(args.drawn ?? [])];
		return buildSavePayload({
			overrides: new Map(),
			geoEdits: new Map(),
			temporalEdits: new Map(),
			inserts: [],
			deletes: [],
			version: 4,
			resolveId: (index) => ids[index] ?? null,
			saved: (index) => index < SAVED.length,
			own: (index, field) => own[`${index}:${field}`] ?? null,
			...args,
		});
	};

	it('an edit of a saved row undone back to its own value sends nothing', () => {
		expect(payloadIsEmpty(payload({ overrides: new Map([['0:label', 'figure']]) }))).toBe(true);
	});

	it('attributes set back to what the row holds send nothing, though the annotator keeps them in its own form', () => {
		// As `attributes_of` keeps them: keys sorted, every value a string, past ASCII escaped by `json.dumps`.
		own['0:metadata'] =
			'{"damaged":"true","order":"3","place":"V\\u00e4ster\\u00e5s","script":"latin"}';
		const sent = payload({
			overrides: new Map([
				['0:metadata', '{"script":"latin","place":"Västerås","order":3,"damaged":true}'],
			]),
		});
		delete own['0:metadata'];

		expect(payloadIsEmpty(sent)).toBe(true);
	});

	it('an edit of a saved row sends that field alone', () => {
		const sent = payload({ overrides: new Map([['1:label', 'figure']]) });

		expect(sent.edits).toEqual([{ id: 'saved-1', label: 'figure' }]);
		expect(sent.inserts).toEqual([]);
	});

	it('a row drawn since the last save travels as one insert carrying its class, geometry, time and span', () => {
		const drawn = makeInsertRow({ shape_type: 'bbox', x: 1, y: 2, width: 3, height: 4 });
		const sent = payload({
			drawn: [drawn.id],
			inserts: [drawn],
			overrides: new Map([['2:label', 'figure']]),
			geoEdits: new Map([[2, { x: 10, y: 20, w: 30, h: 40, polygon: null }]]),
			temporalEdits: new Map([[2, { time_start: 5, time_end: 9 }]]),
			spanEdits: new Map([[2, { char_start: 1, char_end: 3 }]]),
		});

		expect(sent.inserts).toEqual([
			{
				...drawn,
				label: 'figure',
				x: 10,
				y: 20,
				width: 30,
				height: 40,
				polygon: [],
				time_start: 5,
				time_end: 9,
				char_start: 1,
				char_end: 3,
			},
		]);
		expect([sent.edits, sent.geometry, sent.temporal, sent.spans]).toEqual([[], [], [], []]);
		// The controller's own row is not changed by building what it sends.
		expect(drawn.label).toBe('');
	});

	it('a row drawn since the last save and then deleted sends nothing', () => {
		const drawn = makeInsertRow({ shape_type: 'bbox' });
		const sent = payload({
			drawn: [drawn.id],
			inserts: [drawn],
			deletes: [drawn.id],
			overrides: new Map([['2:label', 'figure']]),
		});

		expect(payloadIsEmpty(sent)).toBe(true);
	});

	it('a saved row deleted sends its delete and none of its edits', () => {
		const sent = payload({
			deletes: ['saved-0'],
			overrides: new Map([['0:label', 'caption']]),
			geoEdits: new Map([[0, { x: 1, y: 1, w: 1, h: 1 }]]),
		});

		expect(sent.deletes).toEqual(['saved-0']);
		expect([sent.edits, sent.geometry]).toEqual([[], []]);
	});
});

describe('metadata as the annotator keeps it', () => {
	it('sorts the keys, spells every value as a string and reads escaped and plain text as one', () => {
		expect(
			canonicalMetadata('{"script":"latin","n":3,"ok":true,"gone":null,"at":"Västerås"}'),
		).toBe(
			canonicalMetadata(
				'{"at":"V\\u00e4ster\\u00e5s","gone":"","n":"3","ok":"true","script":"latin"}',
			),
		);
	});

	it('spells a nested value as Python does, past ASCII escaped', () => {
		expect(canonicalMetadata('{"p":{"town":"Åre","page":3}}')).toBe(
			JSON.stringify({ p: '{"town":"\\u00c5re","page":3}' }),
		);
	});

	it('reads an empty column as no attributes, and text that is not an object as itself', () => {
		expect(canonicalMetadata('')).toBe('{}');
		expect(canonicalMetadata('[1]')).toBe('[1]');
		expect(canonicalMetadata('{oops')).toBe('{oops');
	});

	it('judges metadata in that form and every other field as its text', () => {
		expect(sameFieldValue('metadata', '{"b":"1","a":"2"}', '{"a":"2","b":1}')).toBe(true);
		expect(sameFieldValue('metadata', '{"a":"2"}', '{"a":"3"}')).toBe(false);
		expect(sameFieldValue('label', '{"b":"1","a":"2"}', '{"a":"2","b":"1"}')).toBe(false);
	});
});
