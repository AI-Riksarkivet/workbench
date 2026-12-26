/**
 * A project's classes, some of which stand under another: what each takes from the ones above it, its path, its branch,
 * and which may be chosen. THE place the app asks (the annotator's is `annotator.projects.ontology.LabelOntology`), so no
 * surface reads a class's own shapes or meaning as if they were all it has. Pure.
 *
 * The list is flat and in the project's order, each class after the one it stands under (the annotator answers it so).
 * A class that stands under none and has none under it is what a project without a tree is made of.
 */

/** A class as an ontology or a publish declares it. */
export interface DeclaredClass {
	readonly name: string;
	/** The class it stands under, or none. */
	readonly parent?: string | null;
	/** Whether it only holds the ones under it, and is no label itself. */
	readonly group?: boolean;
}

/** What a class says of itself that the ones under it take where they say nothing. */
interface Inherited<A extends { readonly name: string }> extends DeclaredClass {
	readonly tools?: readonly string[];
	readonly attributes?: readonly A[];
	readonly transcribe?: boolean | null;
	readonly meaning?: string;
}

/** The classes above `name`, the nearest first. */
function above<C extends DeclaredClass>(byName: ReadonlyMap<string, C>, name: string): C[] {
	const out: C[] = [];
	const seen = new Set([name]);
	let parent = byName.get(name)?.parent;
	while (parent && !seen.has(parent)) {
		seen.add(parent);
		const held = byName.get(parent);
		if (held === undefined) break;
		out.push(held);
		parent = held.parent;
	}
	return out;
}

/** Where a class stands: its names from the top to itself, and whether any stands under it. */
export interface Place {
	readonly path: readonly string[];
	readonly holds: boolean;
}

/** Where each class stands, by its name. */
export function placesOf(classes: readonly DeclaredClass[]): Map<string, Place> {
	const byName = new Map(classes.map((c) => [c.name, c]));
	const holding = new Set(classes.map((c) => c.parent));
	return new Map(
		classes.map((c) => [
			c.name,
			{
				path: [c, ...above(byName, c.name)].map((one) => one.name).toReversed(),
				holds: holding.has(c.name),
			},
		]),
	);
}

/** Whether any class stands under another. */
export const isTree = (classes: readonly DeclaredClass[]): boolean =>
	classes.some((c) => Boolean(c.parent));

/** `name` and every class under it. */
export function branchOf(classes: readonly DeclaredClass[], name: string): Set<string> {
	const branch = new Set([name]);
	// The list has each class after the one it stands under, so one pass meets every one.
	for (const c of classes) if (c.parent && branch.has(c.parent)) branch.add(c.name);
	return branch;
}

/** A path as it is read. */
export const pathText = (path: readonly string[]): string => path.join(' › ');

/** The classes as a filter lists them, each by its path: one names every label of its branch. */
export function classOptions(
	classes: readonly DeclaredClass[],
): { value: string; label: string }[] {
	const places = placesOf(classes);
	return classes.map((c) => ({
		value: c.name,
		label: pathText(places.get(c.name)?.path ?? [c.name]),
	}));
}

/** What a class has once what it says nothing of is taken from the ones above it. */
export interface Standing<A> {
	/** The shapes it may be drawn with; empty is any. */
	readonly tools: readonly string[];
	readonly attributes: readonly A[];
	readonly transcribe: boolean;
	readonly meaning: string;
	/** The class whose words `meaning` is, where it is not its own. */
	readonly meaningOf: string | null;
}

/** `classes`, each with what it takes from the ones above it. */
export function standing<A extends { readonly name: string }, C extends Inherited<A>>(
	classes: readonly C[],
): (C & Standing<A>)[] {
	const byName = new Map(classes.map((c) => [c.name, c]));
	return classes.map((c) => {
		const line = [c, ...above(byName, c.name)];
		const meant = line.find((one) => one.meaning);
		// From the top down, so a class's own attribute stands in place of one of its name above it.
		const attributes = new Map<string, A>();
		for (const one of line.toReversed())
			for (const attribute of one.attributes ?? []) attributes.set(attribute.name, attribute);
		return {
			...c,
			tools: line.find((one) => one.tools?.length)?.tools ?? [],
			attributes: [...attributes.values()],
			transcribe: line.find((one) => typeof one.transcribe === 'boolean')?.transcribe ?? false,
			meaning: meant?.meaning ?? '',
			meaningOf: meant === undefined || meant === c ? null : meant.name,
		};
	});
}

/** The classes a label may carry: every one that does not only group others. */
export const choosable = <C extends DeclaredClass>(classes: readonly C[]): C[] =>
	classes.filter((c) => !c.group);

/** One class as a list of them shows it. */
export interface ClassRow<C extends DeclaredClass> {
	readonly of: C;
	/** How deep it stands, 0 at the top. */
	readonly level: number;
	/** Whether it may be chosen here; one that may not is there to be opened. */
	readonly offered: boolean;
	/** Whether what stands under it is shown; null where nothing of it is offered. */
	readonly open: boolean | null;
	/** The classes above it, said beside it where they are not shown over it. */
	readonly under: string;
}

/** The rows of a list of `classes` in which `offered` may be chosen: those and the ones they stand under, a branch's shown
 *  while it is in `open`. */
export function classRows<C extends DeclaredClass>(
	classes: readonly C[],
	offered: readonly C[],
	open: ReadonlySet<string>,
): ClassRow<C>[] {
	const places = placesOf(classes);
	const may = new Set(offered.map((c) => c.name));
	const leads = new Set(offered.flatMap((c) => places.get(c.name)?.path.slice(0, -1) ?? []));
	// A label no class declares stands at the top, as on a canvas whose ontology names none.
	const all = classes.length > 0 ? classes : offered;
	return all
		.filter((c) => may.has(c.name) || leads.has(c.name))
		.filter((c) => (places.get(c.name)?.path.slice(0, -1) ?? []).every((name) => open.has(name)))
		.map((c) => ({
			of: c,
			level: (places.get(c.name)?.path.length ?? 1) - 1,
			offered: may.has(c.name),
			open: leads.has(c.name) ? open.has(c.name) : null,
			under: '',
		}));
}

/** The rows of what `typed` finds among `offered`, at any level: the classes whose name starts with it (any case), then
 *  those that contain it, then those under a class that does; each says the ones it stands under. */
export function foundRows<C extends DeclaredClass>(
	classes: readonly C[],
	offered: readonly C[],
	typed: string,
): ClassRow<C>[] {
	const q = typed.trim().toLowerCase();
	const places = placesOf(classes);
	const lead = (c: C): readonly string[] => places.get(c.name)?.path.slice(0, -1) ?? [];
	const rank = (c: C): number => {
		const name = c.name.toLowerCase();
		if (name.startsWith(q)) return 0;
		if (name.includes(q)) return 1;
		return lead(c).some((one) => one.toLowerCase().includes(q)) ? 2 : 3;
	};
	return [0, 1, 2].flatMap((wanted) =>
		offered
			.filter((c) => rank(c) === wanted)
			.map((c) => ({ of: c, level: 0, offered: true, open: null, under: pathText(lead(c)) })),
	);
}

/** The most classes offered as buttons of their own where there is a tree: those a digit picks. */
const MOST_BUTTONS = 9;

/** The classes offered as buttons of their own: every one of a flat list, and of a tree the first nine, which have a digit,
 *  with those of `chosen` past them. The rest are found in the whole list. */
export function buttonsOf<C extends DeclaredClass>(
	offered: readonly C[],
	tree: boolean,
	chosen: Iterable<string> = [],
): C[] {
	if (!tree) return [...offered];
	const also = new Set(chosen);
	return offered.filter((c, i) => i < MOST_BUTTONS || also.has(c.name));
}
