import { describe, expect, it } from 'vitest';
import {
	classesFor,
	classForKey,
	regionClasses,
	submitBlockers,
	type AttrSpec,
	submittable,
	unsettledProposals,
	type ClassDef,
} from './classes.ts';

const c = (name: string, tools: string[] = [], over: Partial<ClassDef> = {}): ClassDef => ({
	name,
	colour: null,
	tools,
	required: false,
	meaning: '',
	example: null,
	...over,
});

const ONTOLOGY = [
	c('seal', ['bbox'], { required: true }),
	c('line', ['polygon']),
	c('damaged', ['tag']),
	c('any'),
];

describe('the classes a region may take', () => {
	it('are those whose tools name its shape or name none, in the ontology’s order', () => {
		expect(classesFor(ONTOLOGY, 'bbox').map((x) => x.name)).toEqual(['seal', 'any']);
	});

	it('leave a whole-item tag class out of the picker', () => {
		expect(regionClasses(ONTOLOGY).map((x) => x.name)).toEqual(['seal', 'line', 'any']);
	});
});

describe('the picker’s keys', () => {
	it('pick the first nine classes by digit and nothing past them', () => {
		const nine = Array.from({ length: 10 }, (_, i) => c(`k${i + 1}`));
		expect([
			classForKey(nine, '1')?.name,
			classForKey(nine, '9')?.name,
			classForKey(nine, '0'),
		]).toEqual(['k1', 'k9', null]);
		expect(classForKey(ONTOLOGY.slice(0, 2), '3')).toBeNull();
	});
});

describe('what blocks a submit', () => {
	it('names each region and text span without a class and each required class missing', () => {
		const blockers = submitBlockers(
			ONTOLOGY,
			[
				{ index: 0, shape: 'bbox', label: '' },
				{ index: 1, shape: 'tag', label: '' },
				{ index: 2, shape: 'polygon', label: 'line' },
				// The item's text is its content, not a mark; a span in it is a mark.
				{ index: 3, shape: 'text', label: '', parentId: '' },
				{ index: 4, shape: 'text', label: '', parentId: 'doc' },
			],
			false,
		);
		expect(blockers).toEqual({
			unlabelled: [0, 4],
			missing: ['seal'],
			empty: false,
			wrong: [],
			unrelated: [],
			proposals: 0,
		});
		expect(submittable(blockers)).toBe(false);
	});

	it('is an empty item, unless the ontology allows one', () => {
		expect(submitBlockers([c('seal')], [], false).empty).toBe(true);
		expect(submittable(submitBlockers([c('seal')], [], true))).toBe(true);
	});

	it('names each attribute and relation the ontology refuses, and each required one missing', () => {
		const spec = (name: string, type: AttrSpec['type'], more: Partial<AttrSpec> = {}) => ({
			name,
			type,
			choices: [],
			required: false,
			...more,
		});
		const row = (index: number, label: string, values: Record<string, string>) => ({
			index,
			id: `s${index}`,
			shape: 'bbox',
			label,
			attributes: () => values,
		});
		const rules = {
			attributes: {
				seal: [
					spec('order', 'int', { required: true }),
					spec('whole', 'bool'),
					spec('wax', 'enum', { choices: ['red', 'green'] }),
				],
			},
			relations: [
				{ name: 'on', from_classes: ['seal'], to_classes: ['line'] },
				{ name: 'beside', required: true },
			],
			links: [
				{ name: 'on', from_shape: 's0', to_shape: 's2' },
				// Another to the same shape, told once.
				{ name: 'on', from_shape: 's1', to_shape: 's2' },
			],
		};
		const blockers = submitBlockers(
			ONTOLOGY,
			[
				row(0, 'seal', { order: '-3', whole: 'true', wax: 'red' }),
				row(1, 'seal', { order: '1_000', whole: 'maybe', wax: 'blue', source: 'ocr' }),
				row(2, 'seal', {}),
			],
			false,
			rules,
		);
		expect(blockers.wrong).toEqual([
			{ index: 1, why: '“order” must be a whole number' },
			{ index: 1, why: '“whole” must be yes or no' },
			{ index: 1, why: '“wax” must be one of red, green' },
			{ index: 1, why: '“source” is no attribute of seal: remove it' },
			{ index: 2, why: '“order” needs a value' },
			{ index: 2, why: 'the relation “on” must end at line' },
		]);
		expect(blockers.unrelated).toEqual(['beside']);
		expect(submittable(blockers)).toBe(false);
		// A task that declares relations and no class is held to them too.
		expect(submitBlockers([], [row(0, '', {})], false, { ...rules, attributes: {} })).toMatchObject(
			{
				unlabelled: [],
				unrelated: ['beside'],
			},
		);
	});

	it('is nothing on a canvas whose ontology names no class', () => {
		expect(submitBlockers([], [{ index: 0, shape: 'bbox', label: '' }], false)).toEqual({
			unlabelled: [],
			missing: [],
			empty: false,
			wrong: [],
			unrelated: [],
			proposals: 0,
		});
	});

	it('counts each proposal nobody kept or removed, whether the ontology names classes or none', () => {
		const rows = [
			{ index: 0, shape: 'bbox', label: 'seal', status: 'prediction' },
			{ index: 1, shape: 'bbox', label: 'seal', status: 'accepted' },
			{ index: 2, shape: 'polygon', label: 'line', status: 'prediction' },
		];
		expect(submitBlockers(ONTOLOGY, rows, false).proposals).toBe(2);
		const none = submitBlockers([], rows, false);
		expect(none.proposals).toBe(2);
		expect(submittable(none)).toBe(false);
	});

	it('judges the contract only on what would be published: a rejected row is left out, a proposal counted only as one', () => {
		const rows = [
			// The only `seal` is a rejected proposal, and an unclassed rejected box: neither is a label.
			{ index: 0, shape: 'bbox', label: 'seal', status: 'rejected' },
			{ index: 1, shape: 'bbox', label: '', status: 'rejected' },
			// An unclassed proposal blocks as a proposal, not as a region without a class.
			{ index: 2, shape: 'bbox', label: '', status: 'prediction' },
		];
		expect(submitBlockers(ONTOLOGY, rows, false)).toEqual({
			unlabelled: [],
			missing: ['seal'],
			empty: true,
			wrong: [],
			unrelated: [],
			proposals: 1,
		});
		expect(submitBlockers(ONTOLOGY, rows, true).empty).toBe(false);
	});

	it.each([
		[
			1,
			'submit',
			'1 proposal on this item is neither kept nor removed: keep or remove it before submitting',
		],
		[
			3,
			'accept',
			'3 proposals on this item are neither kept nor removed: keep or remove each before accepting',
		],
		[
			1,
			'fix_and_accept',
			'1 proposal on this item is neither kept nor removed: keep or remove it before accepting',
		],
	] as const)('is said for %i proposal(s) at %s in the annotator’s words', (count, event, said) => {
		expect(unsettledProposals(count, event)).toBe(said);
	});
});
