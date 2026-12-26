/**
 * The item's own columns.
 *
 * The queue's five columns were all task ADMINISTRATION — key, state, lease, provenance, actions.
 * Nothing described the thing being labelled, so the questions that decide what to work on next
 * ("which of these did the machine call `letter`", "show me the audio ones", "which came from vasa")
 * had no answer in the table.
 *
 * The first test is the load-bearing one: `prediction` was added to the task server-side and never
 * declared in the client's wire schema, so valibot stripped it in silence — the label a bulk send
 * applied was invisible in the very queue you review it from.
 */

import { describe, expect, it } from 'vitest';
import * as v from 'valibot';

import {
	corpusText,
	datasetShortNames,
	mediaText,
	predictedLabels,
	suggestedTags,
} from './item-columns.ts';
import { TaskDetailSchema } from '#lib/api/projects.types.ts';
import type { TaskDetail } from '#lib/api/projects.types.ts';

function task(over: Partial<TaskDetail> = {}): TaskDetail {
	return {
		task_id: 't1',
		project_id: 'p1',
		state: 'unassigned',
		assignee: null,
		source: { kind: 'chunks', keys: ['doc/1/1'], where: null },
		media: { kind: 'image' },
		prediction: [],
		review_notes: [],
		legal_events: [],
		...over,
	} as unknown as TaskDetail;
}

describe('the prediction must SURVIVE the wire schema', () => {
	it('decodes a task carrying a prediction, keeping the SERVER-stamped source', () => {
		// The defect. The server returns the whole task document (list_project_tasks spreads `**doc`),
		// so `prediction` is on the wire — but valibot's `v.object` strips what it does not declare,
		// in silence. Every bulk-applied label was invisible in the queue that reviews it.
		const decoded = v.parse(TaskDetailSchema, {
			task_id: 't1',
			project_id: 'p1',
			work_readable: true,
			state: 'unassigned',
			source: { kind: 'chunks', keys: ['doc/1/1'] },
			media: { kind: 'image' },
			prediction: [{ shape_type: 'tag', label: 'letter', source: 'bulk' }],
		});

		expect(decoded.prediction?.[0]?.label).toBe('letter');
		// The source tells suggested work from drawn work.
		expect(decoded.prediction?.[0]?.source).toBe('bulk');
	});

	it('defaults to an empty list for a task with no prediction', () => {
		const decoded = v.parse(TaskDetailSchema, {
			task_id: 't1',
			project_id: 'p1',
			work_readable: true,
			state: 'unassigned',
			source: { kind: 'chunks', keys: ['k'] },
			media: { kind: 'image' },
		});

		expect(decoded.prediction).toEqual([]);
	});
});

describe('the label column', () => {
	it('reads the labels off the prediction', () => {
		expect(predictedLabels(task({ prediction: [{ shape_type: 'tag', label: 'letter' }] }))).toEqual(
			['letter'],
		);
	});

	it('shows EVERY distinct label, not just the first', () => {
		// A bulk send attaches one tag, but an import or a model can carry several shapes. Showing
		// only the first silently misreports a multi-label item.
		const t = task({
			prediction: [
				{ shape_type: 'tag', label: 'letter' },
				{ shape_type: 'bbox', label: 'stamp' },
			],
		});

		expect(predictedLabels(t)).toEqual(['letter', 'stamp']);
	});

	it('de-duplicates a label repeated across shapes', () => {
		const t = task({
			prediction: [
				{ shape_type: 'bbox', label: 'stamp' },
				{ shape_type: 'bbox', label: 'stamp' },
			],
		});

		expect(predictedLabels(t)).toEqual(['stamp']);
	});

	it('drops shapes with no label rather than rendering a blank entry', () => {
		const t = task({
			prediction: [{ shape_type: 'bbox' }, { shape_type: 'tag', label: 'letter' }],
		});

		expect(predictedLabels(t)).toEqual(['letter']);
	});
});

describe('the labels of the whole item it was sent with', () => {
	it('are its suggested tags with the source each was stamped with, of the classes it takes as a tag now', () => {
		const prediction = [
			{ shape_type: 'tag', label: 'letter', source: 'bulk' },
			{ shape_type: 'tag', label: 'now a box', source: 'bulk' },
			{ shape_type: 'tag', label: 'gone', source: 'bulk' },
			{ shape_type: 'tag', label: 'any shape', source: 'bulk' },
			{ shape_type: 'bbox', label: 'letter in a corner', source: 'bulk' },
		] as TaskDetail['prediction'];
		const ontology = {
			classes: [
				{ name: 'letter', tools: ['bbox', 'tag'] },
				{ name: 'now a box', tools: ['bbox'] },
				{ name: 'any shape', tools: [] },
				{ name: 'letter in a corner', tools: ['bbox', 'tag'] },
			],
		} as unknown as TaskDetail['ontology'];

		expect([...suggestedTags(task({ prediction, ontology }))]).toEqual([
			['letter', 'bulk'],
			['any shape', 'bulk'],
		]);
		// An item sent with no classes takes any label.
		expect([...suggestedTags(task({ prediction })).keys()]).toEqual([
			'letter',
			'now a box',
			'gone',
			'any shape',
		]);
	});
});

describe('the corpus and modality columns', () => {
	it('reads the corpus off source.where', () => {
		expect(corpusText(task({ source: { kind: 'chunks', keys: ['k'], where: 'vasa' } }))).toBe(
			'vasa',
		);
	});

	it('renders the DEFAULT corpus as empty, not as the word "default"', () => {
		// The column filters by substring, so a placeholder would make `default` match items whose
		// corpus is genuinely named that.
		expect(corpusText(task())).toBe('');
	});

	it('reads the modality off media.kind', () => {
		expect(mediaText(task({ media: { kind: 'audio' } }))).toBe('audio');
	});
});

describe('datasetShortNames', () => {
	it.each([
		['one dataset alone is its last part', ['lake~acme$letters'], ['letters']],
		[
			'datasets that differ in their last part are named by it',
			['lake~acme$letters', 'lake~acme$maps'],
			['letters', 'maps'],
		],
		[
			'datasets that share a last part are named by as many parts as tell them apart',
			['demo~demo$corpus', 'lake~acme$workbench_demo$corpus'],
			['demo/corpus', 'workbench_demo/corpus'],
		],
		[
			'a dataset whose every part another ends with keeps its whole id',
			['acme$letters', 'lake~acme$letters'],
			['acme$letters', 'lake/acme/letters'],
		],
	])('%s', (_, ids, names) => {
		const short = datasetShortNames(ids);
		expect(ids.map((id) => short.get(id))).toEqual(names);
	});
});
