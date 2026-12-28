/**
 * The YAML task definition — the human vocabulary over the wire ontology.
 *
 * The wire's `tools` conflates drawing geometry, span capability and tag-ness, and cannot say
 * "carries transcription" at all — the YAML says each in its own place (draw / span / tag /
 * transcribe). These tests pin the mapping both ways, the strictness (unknown keys are ERRORS,
 * mirroring the server's extra="forbid" — a typo must never silently drop a constraint), and
 * the ghost-edge filter on relations.
 */

import { describe, expect, it } from 'vitest';
import { PROJECT_TEMPLATES } from './templates.ts';
import {
	type TaskDraft,
	draftClassFromWire,
	draftClasses,
	draftFaults,
	draftStanding,
	emptyClass,
	newClass,
	rearranged,
	toolsOf,
	draftToOntology,
	draftToYaml,
	parseTaskYaml,
	withTool,
	withTranscribe,
} from './task-yaml.ts';
import { nest, unnest } from './class-outline.ts';

const DRAFT: TaskDraft = {
	kind: 'ocr-layout',
	classes: [
		{
			name: 'paragraph',
			meaning: 'A block of running text.',
			example: { dataset: 'lake~acme$letters', key: 'letter-001/0', table: 'replies' },
			draw: ['polygon', 'bbox'],
			span: false,
			tag: false,
			transcribe: true,
			required: true,
			fields: [
				{ name: 'order', type: 'int', options: [], required: true },
				{ name: 'script', type: 'enum', options: ['blackletter', 'cursive'], required: false },
			],
		},
		{
			name: 'person',
			meaning: '',
			example: null,
			draw: [],
			span: true,
			tag: false,
			transcribe: null,
			required: false,
			fields: [],
		},
		{
			name: 'damaged',
			meaning: '',
			example: null,
			draw: [],
			span: false,
			tag: true,
			transcribe: null,
			required: false,
			fields: [],
		},
	],
	relations: [
		{ name: 'annotates', from: ['person'], to: ['paragraph'], directed: true, required: false },
	],
	allowEmpty: undefined,
};

describe('draft → YAML → draft', () => {
	it('round-trips every capability, field and relation', () => {
		const { draft, errors } = parseTaskYaml(draftToYaml(DRAFT));
		expect(errors).toEqual([]);
		expect(draft).toEqual(DRAFT);
	});

	it('the YAML separates what the wire conflates', () => {
		const yaml = draftToYaml(DRAFT);
		expect(yaml).toContain('task: ocr-layout');
		expect(yaml).toContain('transcribe: true');
		expect(yaml).toContain('span: true');
		expect(yaml).toContain('tag: true');
		// The wire's dialect never leaks into the human surface.
		expect(yaml).not.toContain('tools:');
		expect(yaml).not.toContain('attributes:');
		expect(yaml).not.toContain('from_classes');
	});
});

describe('draft → wire ontology', () => {
	it('maps the vocabulary back onto tools/attributes/relations', () => {
		const ontology = draftToOntology(DRAFT);
		expect(ontology.kind).toBe('ocr-layout');
		expect(ontology.classes[0]).toMatchObject({
			name: 'paragraph',
			meaning: 'A block of running text.',
			example: { dataset: 'lake~acme$letters', key: 'letter-001/0', table: 'replies' },
			tools: ['polygon', 'bbox'],
			transcribe: true,
			required: true,
		});
		expect(ontology.classes[1]).toMatchObject({ name: 'person', tools: ['text'] });
		expect(ontology.classes[2]).toMatchObject({ name: 'damaged', tools: ['tag'] });
		const attrs = (ontology.classes[0] as { attributes: Record<string, unknown>[] }).attributes;
		expect(attrs[0]).toEqual({ name: 'order', type: 'int', required: true });
		expect(attrs[1]).toEqual({
			name: 'script',
			type: 'enum',
			choices: ['blackletter', 'cursive'],
			required: false,
		});
		expect(ontology.relations[0]).toEqual({
			name: 'annotates',
			from_classes: ['person'],
			to_classes: ['paragraph'],
		});
	});

	it('drops classes that can produce nothing, and the ghost edges they leave', () => {
		const ontology = draftToOntology({
			...DRAFT,
			classes: [
				{ ...DRAFT.classes[0]!, name: '  ' }, // unnamed → dropped
				DRAFT.classes[1]!, // person survives
				{ ...DRAFT.classes[2]!, tag: false }, // no capability at all → dropped
			],
		});
		expect(ontology.classes.map((c) => c.name)).toEqual(['person']);
		// `annotates` named paragraph, which no longer exists — the edge must not reach the server.
		expect(ontology.relations).toEqual([]);
	});
});

describe('wire → draft (seeding from a template)', () => {
	it('splits tools into draw/span/tag and carries transcribe', () => {
		const ocr = PROJECT_TEMPLATES.find((t) => t.id === 'ocr-layout')!;
		const paragraph = draftClassFromWire(ocr.ontology.classes[1]!);
		expect(paragraph).toMatchObject({
			draw: ['polygon', 'bbox'],
			span: false,
			tag: false,
			transcribe: true,
		});
		const person = draftClassFromWire(ocr.ontology.classes[4]!);
		expect(person).toMatchObject({ draw: [], span: true, tag: false, transcribe: null });
		const damaged = draftClassFromWire(ocr.ontology.classes[6]!);
		expect(damaged).toMatchObject({ draw: [], span: false, tag: true });
	});
});

describe('strict parsing — a typo is an error, never a silent drop', () => {
	it('unknown keys are named at every level', () => {
		const { errors } = parseTaskYaml(
			['labels:', '  - name: a', '    draw: [bbox]', '    atributes: []', 'allowempty: true'].join(
				'\n',
			),
		);
		expect(errors.some((e) => e.includes('atributes'))).toBe(true);
		expect(errors.some((e) => e.includes('allowempty'))).toBe(true);
	});

	it('an unknown draw tool is refused with the legal list', () => {
		const { errors } = parseTaskYaml('labels:\n  - name: a\n    draw: [rectangle]');
		expect(errors[0]).toContain('rectangle');
		expect(errors[0]).toContain('bbox');
	});

	it('broken YAML reports the parser message instead of throwing', () => {
		const { errors } = parseTaskYaml('labels: [unclosed');
		expect(errors).toHaveLength(1);
	});

	it('an empty document parses to an empty draft with no errors', () => {
		const { draft, errors } = parseTaskYaml('');
		expect(errors).toEqual([]);
		expect(draft.classes).toEqual([]);
	});

	it('options imply enum; a declared enum without options is refused', () => {
		const ok = parseTaskYaml(
			'labels:\n  - name: a\n    draw: [bbox]\n    fields:\n      - name: s\n        options: [x, y]',
		);
		expect(ok.errors).toEqual([]);
		expect(ok.draft.classes[0]?.fields[0]).toMatchObject({ type: 'enum', options: ['x', 'y'] });
		const bad = parseTaskYaml(
			'labels:\n  - name: a\n    fields:\n      - name: s\n        type: enum',
		);
		expect(bad.errors.some((e) => e.includes('options'))).toBe(true);
	});
});

describe('classes under others', () => {
	const TREE = `labels:
  - name: letter
    group: true
    meaning: Someone writes to someone.
    draw: [bbox]
    tag: true
    transcribe: true
  - name: seal
    tag: true
  - name: love letter
    parent: private letter
    transcribe: false
  - name: private letter
    parent: letter
`;

	it('are read in any order, written with their parent, and sent with what they say themselves alone', () => {
		const { draft, errors } = parseTaskYaml(TREE);
		expect(errors).toEqual([]);
		expect(parseTaskYaml(draftToYaml(draft)).draft).toEqual(draft);
		expect(draftToYaml(draft)).not.toContain('level');

		expect(draftToOntology(draft).classes).toEqual([
			{
				name: 'letter',
				group: true,
				meaning: 'Someone writes to someone.',
				tools: ['bbox', 'tag'],
				transcribe: true,
				required: false,
				attributes: [],
			},
			{ name: 'private letter', parent: 'letter', tools: [], required: false, attributes: [] },
			{
				name: 'love letter',
				parent: 'private letter',
				tools: [],
				transcribe: false,
				required: false,
				attributes: [],
			},
			{ name: 'seal', tools: ['tag'], required: false, attributes: [] },
		]);
		expect(draftClasses(draftToOntology(draft).classes)).toEqual(draft.classes);
	});

	it('that make no tree are named where they are written', () => {
		const { errors } = parseTaskYaml(`labels:
  - { name: a, tag: true, parent: gone }
  - { name: b, tag: true, group: true }
  - { name: c, tag: true, parent: d }
  - { name: d, tag: true, parent: c }
  - { name: 1a, tag: true }
  - { name: 2a, parent: 1a }
  - { name: 3a, parent: 2a }
  - { name: 4a, parent: 3a }
  - { name: 5a, parent: 4a }
  - { name: 6a, parent: 5a }
`);
		expect(errors).toEqual([
			'labels[0].parent: `gone` is not one of the labels',
			'labels[1]: `b` only groups labels, and none stands under it',
			'labels[2].parent: `c` stands under itself',
			'labels[3].parent: `d` stands under itself',
			'labels[9].parent: `6a` stands deeper than 5 levels',
		]);
	});

	it('that no label could be made with are named before they are sent, and never sent as one any mark fits', () => {
		const row = (
			name: string,
			level: number,
			more: object = {},
		): (typeof DRAFT.classes)[number] => ({
			...emptyClass(),
			name,
			level,
			...more,
		});
		const box = { draw: ['bbox'] };
		const cases = [
			[row('A', 0), row('B', 1, box)],
			[row('', 0, box), row('B', 1)],
			[row('G', 0, { group: true }), row('B', 1)],
			[row('G', 0, { group: true, ...box }), row('', 1)],
			[row('A', 0, box), row('A', 0, box)],
			[row('G', 0, { group: true }), row('B', 1, box), row('', 0)],
			[row(`Letters ${'x'.repeat(200)}`, 0, box)],
		];
		expect(cases.map(draftFaults)).toEqual([
			['“A” cannot be marked yet: choose how it is drawn or tagged, or make it only a group.'],
			['A label with others under it needs a name.'],
			['“B” cannot be marked yet: choose how it is drawn or tagged.'],
			['“G” is only a group, and no label under it has a name.'],
			['Two labels are called “A”.'],
			[],
			['“Letters xxxxxxxxxxxxxxxxxxxxxx…” is too long: a name takes at most 128 characters.'],
		]);
		const sent = cases.map((classes) =>
			draftToOntology({ ...DRAFT, classes, relations: [] }).classes.map((c) => [c.name, c.tools]),
		);
		expect(sent.slice(0, 4)).toEqual([[['B', ['bbox']]], [['B', ['bbox']]], [], []]);
	});

	it('under a name two labels have are read once, and the name is said', () => {
		const { draft, errors } = parseTaskYaml(`labels:
  - { name: B, tag: true, parent: A }
  - { name: A, tag: true }
  - { name: A, tag: true }
`);
		expect(errors).toEqual(['Two labels are called “A”.']);
		expect(draft.classes.map((c) => c.name)).toEqual(['A', 'B', 'A']);
	});

	it('added in the form and put under one take its marks, and taken out keep them', () => {
		const letter = { ...emptyClass(), name: 'letter', tag: true, transcribe: true };
		const added = { ...newClass(), name: 'private' };
		const under = rearranged([letter, added], nest([letter, added], 1));
		expect([toolsOf(under[1]!), under[1]!.transcribe]).toEqual([[], null]);
		expect(rearranged(under, unnest(under, 1))[1]).toMatchObject({ draw: ['bbox'], tag: false });

		// One whose marks were pressed says its own wherever it stands.
		const own = withTool([letter, added], 1, 'mask');
		expect(rearranged([letter, own], nest([letter, own], 1))[1]!.draw).toEqual(['bbox', 'mask']);
		const said = [letter, { ...emptyClass(), name: 'private', level: 1 }];
		expect(rearranged(said, unnest(said, 1))[1]).toMatchObject({ tag: true, transcribe: true });
	});

	it('carry text as the class they are put under does, now and once it is pressed there, unless they said', () => {
		const top = ['letter', 'private'].map((name) => ({ ...emptyClass(), name, tag: true }));
		const put = rearranged(top, nest(top, 1));
		expect(draftToYaml({ ...DRAFT, classes: put, relations: [] })).not.toContain('transcribe');
		const over = [withTranscribe(put, 0), put[1]!];
		expect(draftStanding(over).map((c) => c.transcribe)).toEqual([true, true]);
		// One that says no still does where it is taken out and put back.
		const no = [over[0]!, withTranscribe(over, 1)];
		const out = rearranged(no, unnest(no, 1));
		const back = rearranged(out, nest(out, 1));
		expect(draftStanding(back).map((c) => c.transcribe)).toEqual([true, false]);
	});

	it('take a mark of their own from those of the class above, and give up one that is the same', () => {
		const { draft } = parseTaskYaml(TREE);
		const [, own] = draft.classes;
		const without = withTool(draft.classes, 1, 'tag');
		expect([without.draw, without.tag]).toEqual([['bbox'], false]);
		const again = withTool([draft.classes[0]!, without], 1, 'tag');
		expect(again).toEqual(own);
		const silent = withTranscribe(draft.classes, 1);
		expect(silent.transcribe).toBe(false);
		expect(withTranscribe([draft.classes[0]!, silent], 1)).toEqual(own);
	});
});
