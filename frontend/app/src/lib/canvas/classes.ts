/**
 * A task's classes as the canvas offers them: which classes a drawn region may take, each one's colour, and what still
 * keeps the item from being submitted. Pure, so the rules are pinned without a canvas.
 *
 * The classes come from the task's captured ontology, never from the labels already on the item: an item nobody has
 * labelled yet has no labels, and a picker built from them offers nothing.
 */
import type { NamedItem } from '#lib/item-link.ts';
import { branchOf, pathText, type DeclaredClass, type Place } from '#lib/labels/class-tree.ts';
import { toolsTake } from '@workbench/labeling/shape-types';

/** One class of the task's ontology, as the canvas needs it: with what it takes from the ones above it (`standing`). */
export interface ClassDef extends DeclaredClass {
	name: string;
	/** The ontology's own colour (`#rrggbb`), or null to take one from the palette. */
	colour: string | null;
	/** The shapes it may be drawn with; empty is any. */
	tools: readonly string[];
	required: boolean;
	/** What it means and when to use it; empty where the task says nothing. */
	meaning: string;
	/** The class whose words `meaning` is, where it is not its own. */
	meaningOf?: string | null;
	/** An item that shows it, or null. */
	example: NamedItem | null;
}

/** An attribute a class declares. Its values are texts, as the annotator reads them. */
export interface AttrSpec {
	name: string;
	type: 'free' | 'int' | 'enum' | 'bool';
	choices: string[];
	required: boolean;
}

/** A relation the ontology declares, and the classes each of its ends may be; none named is any. */
export interface DeclaredRelation {
	name: string;
	from_classes?: string[] | undefined;
	to_classes?: string[] | undefined;
	required?: boolean | undefined;
}

/** What is wrong with `value` for attribute `spec`, in words that follow its name; null where it may stand. */
export function attributeFault(spec: AttrSpec, value: string): string | null {
	if (value === '') return spec.required ? 'needs a value' : null;
	if (spec.type === 'int' && !/^[ \t\n\r\f\v]*[+-]?[0-9]+[ \t\n\r\f\v]*$/.test(value))
		return 'must be a whole number';
	if (spec.type === 'bool' && !/^(true|false|1|0)$/i.test(value)) return 'must be yes or no';
	if (spec.type === 'enum' && !spec.choices.includes(value))
		return `must be one of ${spec.choices.join(', ')}`;
	return null;
}

/** The shapes that mark a region of the item. A `tag` is a whole-item choice and a `text` its own content (a span is a
 *  range into another row's text), so neither is a region that takes a class from the picker. */
const REGION_SHAPES: ReadonlySet<string> = new Set([
	'bbox',
	'polygon',
	'mask',
	'keypoint',
	'polyline',
	'segment',
]);

/** The classes a region drawn with `shape` may take: those whose tools name it or name nothing, in the ontology's
 *  order, every tag-only and text-only class left out, and every class that only groups others. */
export function classesFor(classes: readonly ClassDef[], shape: string): ClassDef[] {
	return classes.filter((c) => !c.group && toolsTake(c.tools, shape));
}

/** The classes any region may take: those that may be drawn with a region shape. */
export function regionClasses(classes: readonly ClassDef[]): ClassDef[] {
	return classes.filter(
		(c) => !c.group && (c.tools.length === 0 || c.tools.some((tool) => REGION_SHAPES.has(tool))),
	);
}

/** One row as the submit check reads it. */
export interface CheckedRow {
	index: number;
	shape: string;
	label: string;
	/** The row whose text a text span ranges into; empty for every other row. */
	parentId?: string;
	/** The row's status: `prediction` is a model's proposal nobody kept or removed yet. */
	status?: string;
	id?: string;
	/** Its attributes' values, asked only of a row whose class declares any. */
	attributes?: () => Record<string, string>;
}

/** What else the ontology holds a submission to. */
export interface Rules {
	attributes: Readonly<Record<string, readonly AttrSpec[]>>;
	relations: readonly DeclaredRelation[];
	links: readonly { name: string; from_shape: string; to_shape: string }[];
}

/** Whether a row marks the item and so takes a class: a region, or a text span (a `text` row naming a parent). A text
 *  that names none is the item's own content (its text, a typed question), as the annotator's submit reads it. */
const marks = (r: CheckedRow): boolean =>
	REGION_SHAPES.has(r.shape) || (r.shape === 'text' && Boolean(r.parentId));

/** What keeps an item from being submitted, in the words the panel shows, with the rows to point at. */
export interface SubmitBlockers {
	/** Regions and text spans that carry no class, while the task's ontology names classes. */
	unlabelled: number[];
	/** Required classes of which no row carries one, nor one under them. */
	missing: string[];
	/** The ontology names classes and no row was drawn, which it refuses unless it allows an empty item. */
	empty: boolean;
	/** Rows whose attributes or relations the ontology refuses, each with why. */
	wrong: { index: number; why: string }[];
	/** Required relations of which none is drawn. */
	unrelated: string[];
	/** How many proposals nobody kept or removed: a submission is a person's, so each is settled first (ADR 0019),
	 *  whatever the ontology names. */
	proposals: number;
}

/** The transitions an item holding a proposal nobody kept or removed is refused (`machines.SETTLES_PROPOSALS`). */
export const SETTLES_PROPOSALS: ReadonlySet<string> = new Set([
	'submit',
	'accept',
	'fix_and_accept',
]);

/** Why an item holding ``count`` proposals nobody kept or removed is not submitted (``event`` `submit`) or accepted
 *  (`accept`, `fix_and_accept`), in the annotator's own words (`annotator.projects.machines.unsettled_proposals`). */
export function unsettledProposals(count: number, event: string): string {
	const doing = event === 'submit' ? 'submitting' : 'accepting';
	return count === 1
		? `1 proposal on this item is neither kept nor removed: keep or remove it before ${doing}`
		: `${count} proposals on this item are neither kept nor removed: keep or remove each before ${doing}`;
}

/** Whether a row would be published as a label: neither turned down (`rejected`) nor a proposal nobody settled
 *  (`prediction`), the one rule the annotator's submit and publish share (`projects.publish.NOT_A_LABEL`). */
const isLabel = (r: CheckedRow): boolean => r.status !== 'rejected' && r.status !== 'prediction';

/** The checks the annotator's submit applies first, read early so the panel can name what to fix
 *  (`annotator.projects.ontology.validate_against_ontology`); the submit still decides. The contract is judged on the
 *  rows that would be published: a rejected row is left out of every check, and a proposal is counted only as one. */
export function submitBlockers(
	classes: readonly ClassDef[],
	rows: readonly CheckedRow[],
	allowEmpty: boolean,
	rules: Rules = { attributes: {}, relations: [], links: [] },
): SubmitBlockers {
	const proposals = rows.filter((r) => r.status === 'prediction').length;
	if (classes.length === 0 && rules.relations.length === 0)
		return {
			unlabelled: [],
			missing: [],
			empty: false,
			wrong: [],
			unrelated: [],
			proposals,
		};
	const labels = rows.filter(isLabel);
	const present = new Set(labels.map((r) => r.label).filter(Boolean));
	const wrong = labels.flatMap((r) => {
		const specs = rules.attributes[r.label] ?? [];
		// A class that declares none takes any.
		if (specs.length === 0) return [];
		const values = r.attributes?.() ?? {};
		const undeclared = Object.keys(values).filter((name) => !specs.some((s) => s.name === name));
		return [
			...specs.flatMap((spec) => {
				const fault = attributeFault(spec, values[spec.name] ?? '');
				return fault === null ? [] : [{ index: r.index, why: `“${spec.name}” ${fault}` }];
			}),
			...undeclared.map((name) => ({
				index: r.index,
				why: `“${name}” is no attribute of ${r.label}: remove it`,
			})),
		];
	});
	const byId = new Map(labels.map((r) => [r.id, r]));
	const drawn = new Set<string>();
	for (const link of rules.links) {
		const [from, to] = [byId.get(link.from_shape), byId.get(link.to_shape)];
		if (from === undefined || to === undefined) continue;
		drawn.add(link.name);
		const relation = rules.relations.find((r) => r.name === link.name);
		for (const [end, row, ends] of [
			['start', from, relation?.from_classes ?? []],
			['end', to, relation?.to_classes ?? []],
		] as const)
			if (ends.length > 0 && !ends.some((name) => branchOf(classes, name).has(row.label))) {
				const why = `the relation “${link.name}” must ${end} at ${ends.join(' or ')}`;
				// A shape at the end of several is told once.
				if (!wrong.some((w) => w.index === row.index && w.why === why))
					wrong.push({ index: row.index, why });
			}
	}
	return {
		wrong,
		unrelated: rules.relations.filter((r) => r.required && !drawn.has(r.name)).map((r) => r.name),
		unlabelled: labels
			.filter((r) => classes.length > 0 && marks(r) && !r.label)
			.map((r) => r.index),
		missing: classes
			.filter((c) => c.required && branchOf(classes, c.name).isDisjointFrom(present))
			.map((c) => c.name),
		empty: labels.length === 0 && !allowEmpty,
		proposals,
	};
}

/** Whether nothing blocks the submit. */
export const submittable = (b: SubmitBlockers): boolean =>
	b.unlabelled.length === 0 &&
	b.missing.length === 0 &&
	b.wrong.length === 0 &&
	b.unrelated.length === 0 &&
	!b.empty &&
	b.proposals === 0;

/** The class a key picks: `1`..`9` the first nine, in order; null for any other key or one past the classes. */
export function classForKey(classes: readonly ClassDef[], key: string): ClassDef | null {
	if (!/^[1-9]$/.test(key)) return null;
	return classes[Number(key) - 1] ?? null;
}

/** What a class's button says of it on being pointed at: the classes it stands under, and what it means. */
export function classTitle(
	c: Pick<ClassDef, 'name' | 'meaning' | 'meaningOf'>,
	places: ReadonlyMap<string, Place>,
): string | undefined {
	const path = places.get(c.name)?.path ?? [];
	const meaning = c.meaningOf ? `${c.meaningOf}: ${c.meaning}` : c.meaning;
	return [path.length > 1 ? pathText(path) : '', meaning].filter(Boolean).join('\n') || undefined;
}
