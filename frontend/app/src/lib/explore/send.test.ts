/**
 * What a project receives from a selection. The rule that matters most is the partial-selection refusal: the atlas lists
 * a selection's rows capped while it reports the true size, and sending the listed half reports success.
 */
import { describe, expect, it } from 'vitest';
import {
	cannotMark,
	keysToSend,
	marksOf,
	predictionFor,
	SEND_TASK_CAP,
	selectionKeys,
	sendItemsFor,
	sendRefusal,
} from './send.ts';

describe('the label a selection gets', () => {
	it('is one whole-item tag, trimmed, with no source', () => {
		expect(predictionFor(' letter ')).toEqual([{ shape_type: 'tag', label: 'letter' }]);
	});

	it('is absent when no label was chosen', () => {
		expect(predictionFor('   ')).toBeUndefined();
	});
});

describe('when a selection cannot be sent', () => {
	it('refuses an empty selection', () => {
		expect(sendRefusal({ fetched: 0, total: 0 })).toMatch(/to have items to send/);
	});

	it('refuses a fully loaded selection over the cap, naming the cap', () => {
		const reason = sendRefusal({ fetched: 1500, total: 1500 });

		expect(reason).toBe(
			`1,500 items selected exceeds the ${SEND_TASK_CAP.toLocaleString()} one send takes: narrow the selection.`,
		);
	});

	it('refuses when fewer items have loaded than are selected', () => {
		expect(sendRefusal({ fetched: 400, total: 900 })).toBe(
			'Only 400 of 900 selected items have loaded: narrow the selection so all of them can be sent.',
		);
	});

	it('refuses with no project chosen', () => {
		expect(sendRefusal({ fetched: 5, total: 5, projectChosen: false })).toBe(
			'Choose a project to send to.',
		);
	});

	it('allows exactly the cap, fully loaded', () => {
		expect(sendRefusal({ fetched: SEND_TASK_CAP, total: SEND_TASK_CAP })).toBeNull();
	});
});

describe('whether a project’s classes can mark the items', () => {
	const boxes = [{ tools: ['bbox'] }, { tools: ['polygon', 'bbox'] }];

	it('says why texts cannot be sent to a project of boxes', () => {
		expect(cannotMark(boxes, 'none')).toEqual({
			marked: 'polygons and rectangles',
			items: 'texts',
		});
	});

	it.each([
		['a picture under a class it can be marked with', boxes, 'image'],
		['a text where one class of several marks words', [...boxes, { tools: ['text'] }], 'none'],
		['anything under a class of any shape', [...boxes, { tools: [] }], 'audio'],
		['anything to a project that names no class', [], 'audio'],
	] as const)('lets %s be sent', (_what, classes, media) => {
		expect(cannotMark(classes, media)).toBeNull();
	});
});

describe('the keys and items a selection produces', () => {
	const keyPath = (h: { doc: string; n: number }) => [encodeURIComponent(h.doc), String(h.n)];

	it('joins the caller descriptor key path, de-duplicated, blank ones dropped', () => {
		const rows = [
			{ doc: 'a b', n: 1 },
			{ doc: 'a b', n: 1 },
			{ doc: 'd1', n: 3 },
		];

		expect(selectionKeys(rows, keyPath)).toEqual(['a%20b/1', 'd1/3']);
		expect(selectionKeys([{ doc: '', n: 0 }], () => [])).toEqual([]);
	});

	it('sends each key from the table it was read from at its version, with the label when one was chosen', () => {
		const from = {
			dataset: 'acme$letters',
			table: 'pages',
			version: 7,
			mediaKind: 'none',
		} as const;

		expect(sendItemsFor(['d1/3'], from, 'letter')).toEqual([
			{
				source: {
					kind: 'chunks',
					keys: ['d1/3'],
					where: 'acme$letters',
					table: 'pages',
					dataset_version: 7,
				},
				media: { kind: 'text' },
				prediction: [{ shape_type: 'tag', label: 'letter' }],
			},
		]);
	});
});

describe('the marks a project made around a selection may take', () => {
	it('are those its items can be given: no rectangle on a text or a recording, no polygon on a film', () => {
		expect(marksOf('none')).toEqual(['text', 'tag']);
		expect(marksOf('audio')).toEqual(['segment', 'tag', 'text']);
		expect(marksOf('video')).toEqual(['bbox', 'segment', 'tag', 'text']);
		expect(marksOf('image')).toEqual(['bbox', 'polygon', 'mask', 'tag', 'text']);
	});
});

describe('what a send carries beside a sampling proposal', () => {
	it('is every candidate without one, else the proposed items left ticked, and with the rest the unchosen too', () => {
		const keys = ['a/0', 'b/0', 'c/0', 'd/0'];
		const chosen = new Set(['a/0', 'b/0', 'c/0']);
		const ticked = new Set(['c/0', 'b/0']);

		expect([
			keysToSend(keys, null),
			keysToSend(keys, { chosen, ticked, everyCandidate: false }),
			keysToSend(keys, { chosen, ticked, everyCandidate: true }),
		]).toEqual([keys, ['b/0', 'c/0'], ['b/0', 'c/0', 'd/0']]);
	});
});
