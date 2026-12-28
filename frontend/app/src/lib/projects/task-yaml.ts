/**
 * The task definition as YAML — the human-readable authoring surface over `LabelOntology`.
 *
 * The form editor exposes the common edits; YAML is the FULL-POWER surface (typed fields,
 * relations, allow_empty) and the exchange format — copy it out, version it, paste it back.
 * The WIRE stays JSON: this module maps between the YAML vocabulary and the ontology document,
 * and nothing downstream knows YAML existed.
 *
 * The vocabulary is deliberately not the wire's. The wire conflates three different things
 * under `tools`: HOW a region is drawn (bbox/polygon/mask/segment), whether the class marks
 * SPANS into text (`text`), and whether it is a whole-item TAG (`tag`) — and it cannot say
 * "carries transcription" at all. The YAML says each thing in its own place:
 *
 *   task: ocr-layout
 *   labels:
 *     - name: paragraph
 *       meaning: A block of running text.   # read where the class is picked
 *       example: { dataset: lake~acme$letters, key: letter-001/0 }   # an item that shows it
 *       draw: [polygon, bbox]     # geometry on the canvas
 *       transcribe: true          # each region carries transcribed text (the `text` facet)
 *       required: true
 *       fields:                   # typed per-region fields ("attributes" on the wire)
 *         - name: order
 *           type: int
 *           required: true
 *         - name: script
 *           options: [blackletter, cursive, print]   # options ⇒ a closed choice
 *     - name: person
 *       span: true                # marks ranges IN the text (NER)
 *     - name: damaged
 *       tag: true                 # a whole-item choice (classification chip)
 *     - name: letter
 *       tag: true
 *       group: true               # only holds the ones under it: no label itself
 *     - name: private letter
 *       parent: letter            # stands under it, and takes what it says nothing of itself from there
 *   relations:
 *     - name: annotates
 *       from: [marginalia]
 *       to: [paragraph]
 *   allow_empty: false
 *
 * Parsing is STRICT, mirroring the server's `extra="forbid"`: an unknown key is an error, not
 * a shrug — `atributes:` silently vanishing is exactly the typo-drops-a-constraint failure the
 * server model exists to refuse.
 */

import { LONGEST } from '#lib/field-limits.ts';
import { parse, stringify } from 'yaml';
import type { NamedItem } from '#lib/item-link.ts';
import { standing } from '#lib/labels/class-tree.ts';
import { DEEPEST, levelOf, outlined, parentOf, under } from './class-outline.ts';

/** One label, in the editor's working vocabulary. */
export interface DraftClass {
	name: string;
	/** How deep it stands: under the nearest class before it that stands one higher (`class-outline.ts`), 0 at the top. */
	level?: number;
	/** Whether it only holds the ones under it. */
	group?: boolean;
	/** Added in the form, and its marks not pressed yet. */
	untouched?: boolean;
	/** What it means and when to use it, read where the class is picked. */
	meaning: string;
	/** An item that shows it. */
	example: NamedItem | null;
	/** Spatial drawing primitives (bbox/polygon/mask/segment). */
	draw: string[];
	/** Marks character ranges IN the text — the NER/span capability (`text` tool on the wire). */
	span: boolean;
	/** A whole-item choice — the classification capability (`tag` tool on the wire). */
	tag: boolean;
	/** Regions of this class carry transcribed text (the row's `text` facet); null where nobody said: as the class it stands
	 *  under, and at the top they carry none. */
	transcribe: boolean | null;
	required: boolean;
	fields: DraftField[];
}

export interface DraftField {
	name: string;
	type: 'free' | 'int' | 'enum' | 'bool';
	options: string[];
	required: boolean;
}

export interface DraftRelation {
	name: string;
	from: string[];
	to: string[];
	directed: boolean;
	required: boolean;
}

/** The whole editable task definition — ONE object, whichever view (form or YAML) edits it. */
export interface TaskDraft {
	kind: string;
	classes: DraftClass[];
	relations: DraftRelation[];
	allowEmpty: boolean | undefined;
}

export const DRAW_TOOLS = ['bbox', 'polygon', 'mask', 'segment'] as const;

/** A label nothing is said of yet, drawn with `draw`. */
export const emptyClass = (draw: string[] = []): DraftClass => ({
	name: '',
	meaning: '',
	example: null,
	draw,
	span: false,
	tag: false,
	transcribe: null,
	required: false,
	fields: [],
});

/** The class "Add label" adds: a rectangle, until its marks are pressed or it is put under a class whose it takes. */
export const newClass = (): DraftClass => ({ ...emptyClass(['bbox']), untouched: true });

/** `after`, the classes of `before` with some put under others or taken out: one whose marks nobody pressed takes those of
 *  the class it now stands under, and one taken out to the top, where there is none to take any from, keeps those that held
 *  of it. */
export function rearranged(
	before: readonly DraftClass[],
	after: readonly DraftClass[],
): DraftClass[] {
	const held = draftStanding(before);
	return after.map((c) => {
		if (c.untouched) {
			return { ...c, draw: levelOf(c) > 0 ? [] : ['bbox'], transcribe: null };
		}
		const was = levelOf(c) > 0 ? -1 : before.findIndex((b) => b.name === c.name && levelOf(b) > 0);
		if (was < 0) return c;
		const { draw, span, tag } = held[was]!;
		const transcribe = c.transcribe ?? (held[was]!.transcribe || null);
		return toolsOf(c).length > 0 ? { ...c, transcribe } : { ...c, draw, span, tag, transcribe };
	});
}

const FIELD_TYPES = new Set(['free', 'int', 'enum', 'bool']);

/** The type-predicate narrow — `Set.has` alone doesn't narrow a string to the union. */
function isFieldType(value: string): value is DraftField['type'] {
	return FIELD_TYPES.has(value);
}

/** Narrow a wire type string to the closed field-type union — 'free' for anything unknown,
 *  because a wire value is data, not a proof, and an `as` cast here would silently launder
 *  whatever a stored ontology happens to carry. */
function fieldType(type: string | undefined): DraftField['type'] {
	return type !== undefined && isFieldType(type) ? type : 'free';
}

/** A template's or a project's classes as the editor holds them. */
export const draftClasses = (
	classes: readonly Parameters<typeof draftClassFromWire>[0][],
): DraftClass[] =>
	outlined(classes).map(({ level, ...c }) => ({
		...draftClassFromWire(c),
		...(level ? { level } : {}),
		...(c.group ? { group: true } : {}),
	}));

/** A class of a draft with what it takes from the ones above it. */
interface DraftStanding extends Pick<DraftClass, 'draw' | 'span' | 'tag' | 'meaning' | 'fields'> {
	transcribe: boolean;
	/** The class whose words `meaning` is, where it is not its own. */
	meaningOf: string | null;
}

/** What each class of `draft` has once what it says nothing of is taken from the ones above it, in the draft's own words,
 *  row for row. */
export function draftStanding(classes: readonly DraftClass[]): DraftStanding[] {
	// By place, not by name: a class may have no name yet, or for a moment another's.
	const rows = classes.map((c, i) => ({
		name: String(i),
		parent: parentOf(classes, i) < 0 ? null : String(parentOf(classes, i)),
		meaning: c.meaning.trim(),
		tools: toolsOf(c),
		transcribe: c.transcribe,
		attributes: c.fields,
	}));
	return standing(rows).map((c) => ({
		draw: c.tools.filter((t) => t !== 'text' && t !== 'tag'),
		span: c.tools.includes('text'),
		tag: c.tools.includes('tag'),
		transcribe: c.transcribe,
		meaning: c.meaning,
		meaningOf: c.meaningOf === null ? null : (classes[Number(c.meaningOf)]?.name.trim() ?? null),
		fields: [...c.attributes],
	}));
}

const pressed = ({ untouched: _, ...c }: DraftClass): DraftClass => c;

/** Class `i` of `classes` with one of its capabilities pressed: one that had none of its own starts from those it takes
 *  from above, and one left with exactly those, or with none, takes them from there again. */
export function withTool(classes: readonly DraftClass[], i: number, tool: string): DraftClass {
	const c = classes[i]!;
	const has = toolsOf(draftStanding(classes)[i]!);
	const next = has.includes(tool) ? has.filter((t) => t !== tool) : [...has, tool];
	const over = parentOf(classes, i);
	const from = over < 0 ? [] : toolsOf(draftStanding(classes)[over]!);
	const own = next.length === from.length && next.every((t) => from.includes(t)) ? [] : next;
	return {
		...pressed(c),
		draw: own.filter((t) => t !== 'text' && t !== 'tag'),
		span: own.includes('text'),
		tag: own.includes('tag'),
	};
}

/** Class `i` of `classes` with its transcription pressed: said of it only where it is not as the class above it. */
export function withTranscribe(classes: readonly DraftClass[], i: number): DraftClass {
	const next = !draftStanding(classes)[i]!.transcribe;
	const over = parentOf(classes, i);
	if (over < 0) return { ...pressed(classes[i]!), transcribe: next || null };
	return {
		...pressed(classes[i]!),
		transcribe: draftStanding(classes)[over]!.transcribe === next ? null : next,
	};
}

/** A class's own capabilities as the wire's one list. */
export const toolsOf = (c: Pick<DraftClass, 'draw' | 'span' | 'tag'>): string[] => [
	...c.draw,
	...(c.span ? ['text'] : []),
	...(c.tag ? ['tag'] : []),
];

/** Split a wire `tools` list into the vocabulary's three capabilities. */
export function draftClassFromWire(c: {
	name: string;
	parent?: string | null;
	group?: boolean;
	meaning?: string;
	example?: NamedItem | null;
	tools: readonly string[];
	transcribe?: boolean | null;
	required?: boolean;
	attributes?: { name: string; type?: string; choices?: string[]; required?: boolean }[];
}): DraftClass {
	return {
		name: c.name,
		meaning: c.meaning ?? '',
		example: c.example ?? null,
		draw: c.tools.filter((t) => t !== 'text' && t !== 'tag'),
		span: c.tools.includes('text'),
		tag: c.tools.includes('tag'),
		transcribe: c.transcribe ?? null,
		required: c.required ?? false,
		fields: (c.attributes ?? []).map((a) => ({
			name: a.name,
			type: a.choices?.length ? 'enum' : fieldType(a.type),
			options: a.choices ? [...a.choices] : [],
			required: a.required ?? false,
		})),
	};
}

/** The wire ontology's class/relation rows, as the create call sends them. */
export interface WireClass {
	name: string;
	parent?: string;
	group?: boolean;
	meaning?: string;
	example?: NamedItem | null;
	tools: string[];
	transcribe?: boolean;
	required: boolean;
	attributes: { name: string; type: string; choices?: string[]; required: boolean }[];
}
export interface WireRelation {
	name: string;
	from_classes: string[];
	to_classes: string[];
	directed?: boolean;
	required?: boolean;
}

/** What a class says of itself, as either document states it: nothing where it says nothing. */
const said = (c: {
	meaning: string;
	example: NamedItem | null;
}): { meaning?: string; example?: NamedItem } => ({
	...(c.meaning.trim() ? { meaning: c.meaning.trim() } : {}),
	...(c.example ? { example: c.example } : {}),
});

/** Whether a class carries transcribed text, where it says so: one under another may say no where that one says yes. */
const transcribed = (c: Pick<DraftClass, 'transcribe'>, under: boolean): { transcribe?: boolean } =>
	c.transcribe || (under && c.transcribe === false) ? { transcribe: c.transcribe } : {};

/** What is wrong with `classes` as they stand, each in words that name the class: what no project can be made of, or
 *  what the annotator would take as something else (it reads a class with no marks as one any mark fits). A row with no
 *  name and none under it is one not filled in yet. */
export function draftFaults(classes: readonly DraftClass[]): string[] {
	const whole = draftStanding(classes);
	const names = classes.map((c) => c.name.trim());
	const faults = classes.flatMap((c, i) => {
		const name = names[i]!;
		const held = under(classes, i);
		if (name === '') return held > 0 ? ['A label with others under it needs a name.'] : [];
		if (name.length > LONGEST.className)
			return [
				`“${name.slice(0, 30)}…” is too long: a name takes at most ${LONGEST.className} characters.`,
			];
		if (names.indexOf(name) < i) return [`Two labels are called “${name}”.`];
		if (c.group) {
			const some = names.slice(i + 1, i + 1 + held).some((one) => one !== '');
			return some ? [] : [`“${name}” is only a group, and no label under it has a name.`];
		}
		if (toolsOf(whole[i]!).length > 0) return [];
		const or = held > 0 ? ', or make it only a group' : '';
		return [`“${name}” cannot be marked yet: choose how it is drawn or tagged${or}.`];
	});
	return [...new Set(faults)];
}

/** The wire ontology document a draft creates — classes with empty names or NO capability, their own
 *  or from a class above, are dropped (a label that can produce nothing), as is a group none of whose own is kept, and
 *  relations survive only while both endpoints exist (a ghost edge would fail the whole create server-side). */
export function draftToOntology(draft: TaskDraft): {
	kind?: string;
	classes: WireClass[];
	relations: WireRelation[];
	allow_empty?: boolean;
} {
	const whole = draftStanding(draft.classes);
	const sent = (i: number): boolean =>
		draft.classes[i]!.name.trim() !== '' && toolsOf(whole[i]!).length > 0;
	const kept = draft.classes.map((c, i) =>
		c.group
			? c.name.trim() !== '' &&
				draft.classes.some(
					(one, j) => j > i && j <= i + under(draft.classes, i) && !one.group && sent(j),
				)
			: sent(i),
	);
	/** The nearest class above row `i` that is sent, which it then stands under. */
	const over = (i: number): string | undefined => {
		let up = parentOf(draft.classes, i);
		while (up >= 0 && !kept[up]) up = parentOf(draft.classes, up);
		return draft.classes[up]?.name.trim();
	};
	const parents = draft.classes.map((_, i) => over(i));
	const classes = draft.classes.flatMap((c, i) => {
		if (!kept[i]) return [];
		const parent = parents[i];
		const one: WireClass = {
			name: c.name.trim(),
			...(parent === undefined ? {} : { parent }),
			...(c.group ? { group: true } : {}),
			...said(c),
			// One that takes its marks from a class not sent says them itself: with none it would take any.
			tools:
				toolsOf(c).length > 0 || c.group || kept[parentOf(draft.classes, i)]
					? toolsOf(c)
					: toolsOf(whole[i]!),
			...transcribed(c, parent !== undefined),
			required: c.required,
			attributes: c.fields
				.filter((f) => f.name.trim() !== '')
				.map((f) => ({
					name: f.name.trim(),
					// `options` present ⇒ enum, whatever `type` says — one signal, not two to disagree.
					type: f.options.length > 0 ? 'enum' : f.type,
					...(f.options.length > 0 ? { choices: f.options } : {}),
					required: f.required,
				})),
		};
		return [one];
	});
	const names = new Set(classes.map((c) => c.name));
	return {
		...(draft.kind ? { kind: draft.kind } : {}),
		classes,
		relations: draft.relations
			.filter((r) => [...r.from, ...r.to].every((n) => names.has(n)))
			.map((r) => ({
				name: r.name,
				from_classes: r.from,
				to_classes: r.to,
				...(r.directed ? {} : { directed: false }),
				...(r.required ? { required: true } : {}),
			})),
		...(draft.allowEmpty !== undefined ? { allow_empty: draft.allowEmpty } : {}),
	};
}

/** Serialize a draft as the YAML the annotator speaks — omitting every default, so the text
 *  reads as the task's actual declarations rather than a form dump. */
export function draftToYaml(draft: TaskDraft): string {
	const doc: Record<string, unknown> = {};
	if (draft.kind) doc.task = draft.kind;
	doc.labels = draft.classes.map((c, i) => ({
		name: c.name,
		...(levelOf(c) > 0 ? { parent: draft.classes[parentOf(draft.classes, i)]?.name } : {}),
		...(c.group ? { group: true } : {}),
		...said(c),
		...(c.draw.length ? { draw: c.draw } : {}),
		...(c.span ? { span: true } : {}),
		...(c.tag ? { tag: true } : {}),
		...transcribed(c, levelOf(c) > 0),
		...(c.required ? { required: true } : {}),
		...(c.fields.length
			? {
					fields: c.fields.map((f) => ({
						name: f.name,
						...(f.options.length
							? { options: f.options }
							: f.type !== 'free'
								? { type: f.type }
								: {}),
						...(f.required ? { required: true } : {}),
					})),
				}
			: {}),
	}));
	if (draft.relations.length) {
		doc.relations = draft.relations.map((r) => ({
			name: r.name,
			from: r.from,
			to: r.to,
			...(r.directed ? {} : { directed: false }),
			...(r.required ? { required: true } : {}),
		}));
	}
	if (draft.allowEmpty !== undefined) doc.allow_empty = draft.allowEmpty;
	return stringify(doc);
}

const KNOWN_TOP = new Set(['task', 'labels', 'relations', 'allow_empty']);
const KNOWN_LABEL = new Set([
	'name',
	'parent',
	'group',
	'meaning',
	'example',
	'draw',
	'span',
	'tag',
	'transcribe',
	'required',
	'fields',
]);
const KNOWN_EXAMPLE = new Set(['dataset', 'key', 'table']);
const KNOWN_FIELD = new Set(['name', 'type', 'options', 'required']);
const KNOWN_RELATION = new Set(['name', 'from', 'to', 'directed', 'required']);

/** Parse the YAML back into a draft. Returns errors instead of throwing — the editor shows
 *  them in place — and is STRICT: unknown keys, wrong shapes and unknown draw tools are named,
 *  never dropped. */
export function parseTaskYaml(text: string): { draft: TaskDraft; errors: string[] } {
	const errors: string[] = [];
	const draft: TaskDraft = { kind: '', classes: [], relations: [], allowEmpty: undefined };
	let doc: unknown;
	try {
		doc = parse(text);
	} catch (e) {
		return { draft, errors: [e instanceof Error ? e.message : String(e)] };
	}
	if (doc === null || doc === undefined) return { draft, errors };
	if (typeof doc !== 'object' || Array.isArray(doc)) {
		return { draft, errors: ['the document must be a mapping (task / labels / relations)'] };
	}
	const top = doc as Record<string, unknown>;
	checkKeys(top, KNOWN_TOP, 'the document', errors);
	if (top.task !== undefined) {
		if (typeof top.task === 'string') draft.kind = top.task;
		else errors.push('`task` must be a string');
	}
	if (top.allow_empty !== undefined) {
		if (typeof top.allow_empty === 'boolean') draft.allowEmpty = top.allow_empty;
		else errors.push('`allow_empty` must be true or false');
	}
	const labels: ParsedLabel[] = [];
	for (const [i, raw] of asList(top.labels, 'labels', errors).entries()) {
		const label = asMapping(raw, `labels[${i}]`, errors);
		if (label) labels.push(parseLabel(label, `labels[${i}]`, errors));
	}
	draft.classes = asOutline(labels, errors);
	for (const [i, raw] of asList(top.relations, 'relations', errors).entries()) {
		const rel = asMapping(raw, `relations[${i}]`, errors);
		if (rel) draft.relations.push(parseRelation(rel, `relations[${i}]`, errors));
	}
	if (errors.length === 0) errors.push(...draftFaults(draft.classes));
	// One message per fault: a repeated mistake (the same unknown tool twice) is said once.
	return { draft, errors: [...new Set(errors)] };
}

/** A label as the document writes it: with the name of the one it stands under, and where it is written. */
type ParsedLabel = DraftClass & { parent: string | null; where: string };

/** The labels as an outline, what is wrong with who stands under whom named where it is written. */
function asOutline(labels: readonly ParsedLabel[], errors: string[]): DraftClass[] {
	// The first of a name is the one it names, as the outline has it.
	const byName = new Map(labels.toReversed().map((c) => [c.name, c]));
	for (const { name, parent, group, where } of labels) {
		if (parent !== null && !byName.has(parent))
			errors.push(`${where}.parent: \`${parent}\` is not one of the labels`);
		if (group && !labels.some((c) => c.parent === name))
			errors.push(`${where}: \`${name}\` only groups labels, and none stands under it`);
		const line = new Set([name]);
		for (let up = parent; up !== null; up = byName.get(up)?.parent ?? null) {
			if (line.has(up)) {
				if (up === name) errors.push(`${where}.parent: \`${name}\` stands under itself`);
				break;
			}
			line.add(up);
		}
		if (line.size > DEEPEST + 1)
			errors.push(`${where}.parent: \`${name}\` stands deeper than ${DEEPEST + 1} levels`);
	}
	return outlined(labels).map(({ parent: _, where: __, ...c }) => c);
}

function parseLabel(label: Record<string, unknown>, where: string, errors: string[]): ParsedLabel {
	checkKeys(label, KNOWN_LABEL, where, errors);
	const c: ParsedLabel = { ...emptyClass(), parent: null, where };
	c.name = requireName(label.name, where, errors);
	if (typeof label.parent === 'string') c.parent = label.parent;
	else if (label.parent != null) errors.push(`${where}.parent must be a label's name`);
	if (asBool(label.group, `${where}.group`, errors)) c.group = true;
	if (typeof label.meaning === 'string') c.meaning = label.meaning;
	else if (label.meaning != null) errors.push(`${where}.meaning must be text`);
	if (label.example != null) c.example = parseExample(label.example, `${where}.example`, errors);
	for (const t of asList(label.draw, `${where}.draw`, errors)) {
		if (typeof t === 'string' && (DRAW_TOOLS as readonly string[]).includes(t)) c.draw.push(t);
		else errors.push(`${where}.draw: \`${String(t)}\` is not one of ${DRAW_TOOLS.join(', ')}`);
	}
	c.span = asBool(label.span, `${where}.span`, errors);
	c.tag = asBool(label.tag, `${where}.tag`, errors);
	c.transcribe =
		label.transcribe == null ? null : asBool(label.transcribe, `${where}.transcribe`, errors);
	c.required = asBool(label.required, `${where}.required`, errors);
	for (const [j, raw] of asList(label.fields, `${where}.fields`, errors).entries()) {
		const field = asMapping(raw, `${where}.fields[${j}]`, errors);
		if (field) c.fields.push(parseField(field, `${where}.fields[${j}]`, errors));
	}
	return c;
}

function parseExample(raw: unknown, where: string, errors: string[]): NamedItem | null {
	if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
		const { dataset, key, table } = raw as Record<string, unknown>;
		checkKeys(raw as Record<string, unknown>, KNOWN_EXAMPLE, where, errors);
		const named = typeof table === 'string' && table !== '';
		if (
			typeof dataset === 'string' &&
			dataset &&
			typeof key === 'string' &&
			key &&
			(named || table == null)
		)
			return { dataset, key, ...(named ? { table } : {}) };
	}
	errors.push(
		`${where} must name an item by its \`dataset\` and its \`key\`, and may name its \`table\``,
	);
	return null;
}

function parseField(field: Record<string, unknown>, where: string, errors: string[]): DraftField {
	checkKeys(field, KNOWN_FIELD, where, errors);
	const options = asList(field.options, `${where}.options`, errors).map(String);
	let type: DraftField['type'] = options.length > 0 ? 'enum' : 'free';
	if (field.type !== undefined) {
		if (typeof field.type === 'string' && isFieldType(field.type)) type = field.type;
		else
			errors.push(
				`${where}.type: \`${String(field.type)}\` is not one of ${[...FIELD_TYPES].join(', ')}`,
			);
	}
	if (type === 'enum' && options.length === 0) errors.push(`${where}: type enum needs \`options\``);
	return {
		name: requireName(field.name, where, errors),
		type,
		options,
		required: asBool(field.required, `${where}.required`, errors),
	};
}

function parseRelation(
	rel: Record<string, unknown>,
	where: string,
	errors: string[],
): DraftRelation {
	checkKeys(rel, KNOWN_RELATION, where, errors);
	return {
		name: requireName(rel.name, where, errors),
		from: asList(rel.from, `${where}.from`, errors).map(String),
		to: asList(rel.to, `${where}.to`, errors).map(String),
		directed: rel.directed === undefined ? true : asBool(rel.directed, `${where}.directed`, errors),
		required: asBool(rel.required, `${where}.required`, errors),
	};
}

// ── the strict little narrows every parser shares ──

function checkKeys(
	obj: Record<string, unknown>,
	known: Set<string>,
	where: string,
	errors: string[],
): void {
	for (const k of Object.keys(obj)) {
		if (!known.has(k))
			errors.push(`${where}: unknown key \`${k}\` — expected ${[...known].join(', ')}`);
	}
}

function asMapping(
	value: unknown,
	where: string,
	errors: string[],
): Record<string, unknown> | null {
	if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	errors.push(`${where} must be a mapping with a \`name\``);
	return null;
}

function requireName(value: unknown, where: string, errors: string[]): string {
	if (typeof value === 'string') return value;
	errors.push(`${where} needs a string \`name\``);
	return '';
}

function asList(value: unknown, where: string, errors: string[]): unknown[] {
	if (value === undefined || value === null) return [];
	if (Array.isArray(value)) return value;
	errors.push(`\`${where}\` must be a list`);
	return [];
}

function asBool(value: unknown, where: string, errors: string[]): boolean {
	if (value === undefined || value === null) return false;
	if (typeof value === 'boolean') return value;
	errors.push(`\`${where}\` must be true or false`);
	return false;
}
