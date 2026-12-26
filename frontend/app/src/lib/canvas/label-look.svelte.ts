/**
 * How the labels look on the labeling canvas, as the person set it: theirs to see by, and no part of anyone's
 * annotations, so it is kept in their browser and never saved with the work.
 *
 * THE PARTS a shape is drawn in (its fill, its outline, a brush mask), each shown or not and how strongly it is drawn; the
 * names over the shapes, shown or not; and THE KINDS of shape not drawn at all (every polygon). One choice for every
 * project, in `localStorage` under `workbench-label-look`.
 *
 * THE CLASSES of a project: the colour and the opacity the person gave one, by project, in `localStorage` under
 * `workbench-class-look`, at most `MOST_PROJECTS` projects, the one set longest ago dropped first; and the classes they
 * hid, for the tab alone, in `sessionStorage` under `workbench.hidden-classes`.
 *
 * Every access is guarded: where storage is refused a choice lasts the page, and what is kept is read as far as it is
 * valid.
 */
import { DEFAULT_ALPHA } from '#lib/gpu/draw/default-alpha.ts';
import type { AnnotationStyle } from '#lib/labels/AnnotationLayer.ts';

const LOOK_KEY = 'workbench-label-look';
const CLASS_KEY = 'workbench-class-look';
const HIDDEN_KEY = 'workbench.hidden-classes';
/** The most projects whose classes are kept. */
export const MOST_PROJECTS = 50;

/** One part of a shape: whether it is drawn, and its alpha when it is. */
export interface Part {
	readonly shown: boolean;
	readonly opacity: number;
}

/** The parts a shape is drawn in. */
const PARTS = ['fill', 'outline', 'masks'] as const;
export type PartName = (typeof PARTS)[number];

/** The kinds of shape a person may leave out whole, by their shape type. Masks are none of them: they are a part. */
export const KINDS = ['bbox', 'polygon', 'polyline', 'keypoint'] as const;
export type Kind = (typeof KINDS)[number];
const isKind = (value: unknown): value is Kind => (KINDS as readonly unknown[]).includes(value);

/** The parts a shape of each kind is seen by: the last is what shows where it is at all. A point has a fill too, but it is
 *  a few pixels of it. A kind the picture draws nothing of (a tag, a region of time, a span of text) is not named. */
const SEEN_BY: Readonly<Record<string, readonly PartName[]>> = {
	bbox: ['fill', 'outline'],
	polygon: ['fill', 'outline'],
	keypoint: ['outline'],
	polyline: ['outline'],
	mask: ['masks'],
};

/** Whether the picture draws shapes of kind `shape`, whatever the look. */
export const onPicture = (shape: string): boolean => shape in SEEN_BY;

/** Whether shapes of kind `shape` may be hidden by their class or their layer: what the picture draws, and a region of
 *  time, which the time strip does. */
export const hideable = (shape: string): boolean => onPicture(shape) || shape === 'segment';

/** Whether `look` leaves nothing of a shape of kind `shape` to see: its kind is left out, or every part it is seen by is
 *  switched off. */
export const unseen = (shape: string, look: LabelLook): boolean =>
	(look.without as readonly string[]).includes(shape) ||
	(SEEN_BY[shape]?.every((part) => !look[part].shown) ?? false);

/** How every shape is drawn, whether the names are over them, and the kinds of shape left out. */
export interface LabelLook extends Readonly<Record<PartName, Part>> {
	readonly names: boolean;
	readonly without: readonly Kind[];
}

export const DEFAULT_LOOK: LabelLook = {
	fill: { shown: true, opacity: DEFAULT_ALPHA.fill },
	outline: { shown: true, opacity: DEFAULT_ALPHA.outline },
	masks: { shown: true, opacity: DEFAULT_ALPHA.masks },
	names: true,
	without: [],
};

/** `look` as the layer of shapes is told it: a part switched off has no alpha. */
export function styleOf(look: LabelLook): Partial<AnnotationStyle> {
	const alpha = ({ shown, opacity }: Part): number => (shown ? opacity : 0);
	return {
		fillAlpha: alpha(look.fill),
		strokeAlpha: alpha(look.outline),
		maskAlpha: alpha(look.masks),
		without: look.without,
	};
}

/** What the person chose of one class: a colour (`#rrggbb`) in place of its own, an opacity, or both. */
export interface ClassLook {
	readonly colour?: string;
	readonly opacity?: number;
}

/** What the person chose of one project's classes. */
export interface ProjectClasses {
	readonly project: string;
	readonly classes: ReadonlyMap<string, ClassLook>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const isOpacity = (value: unknown): value is number =>
	typeof value === 'number' && value >= 0 && value <= 1;
const isColour = (value: unknown): value is string =>
	typeof value === 'string' && /^#[0-9a-f]{6}$/.test(value);

/** What was written, or null for what is no JSON. */
function parsed(raw: string | null): unknown {
	if (raw === null) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

/** The look `raw` keeps, or the default for each thing it does not hold or holds no valid value of. */
export function keptLook(raw: string | null): LabelLook {
	const kept = parsed(raw);
	if (!isRecord(kept)) return DEFAULT_LOOK;
	const part = (name: PartName): Part => {
		const value = kept[name];
		const { shown, opacity } = DEFAULT_LOOK[name];
		if (!isRecord(value)) return DEFAULT_LOOK[name];
		return {
			shown: typeof value['shown'] === 'boolean' ? value['shown'] : shown,
			opacity: isOpacity(value['opacity']) ? value['opacity'] : opacity,
		};
	};
	return {
		fill: part('fill'),
		outline: part('outline'),
		masks: part('masks'),
		names: typeof kept['names'] === 'boolean' ? kept['names'] : DEFAULT_LOOK.names,
		without: Array.isArray(kept['without'])
			? KINDS.filter((kind) => (kept['without'] as unknown[]).includes(kind))
			: DEFAULT_LOOK.without,
	};
}

/** The projects' classes `raw` keeps (`[{ project, classes: [[name, { colour, opacity }]] }]`), the one set last at the
 *  end: what is no class's look is left out, and a project that then holds none with it. */
function keptClasses(raw: string | null): ProjectClasses[] {
	const kept = parsed(raw);
	if (!Array.isArray(kept)) return [];
	const projects: ProjectClasses[] = [];
	for (const entry of kept) {
		if (!isRecord(entry)) continue;
		const { project, classes: pairs } = entry;
		if (typeof project !== 'string' || !Array.isArray(pairs)) continue;
		const classes = new Map<string, ClassLook>();
		for (const pair of pairs) {
			if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !isRecord(pair[1])) continue;
			const { colour, opacity } = pair[1];
			const look = {
				...(isColour(colour) ? { colour } : {}),
				...(isOpacity(opacity) ? { opacity } : {}),
			};
			if (Object.keys(look).length > 0) classes.set(pair[0], look);
		}
		if (classes.size > 0) projects.push({ project, classes });
	}
	return projects;
}

/** `projects` with class `name` of `project` looking as `look` says (null: nothing of the person's), that project now
 *  the one set last. */
function withClass(
	projects: readonly ProjectClasses[],
	project: string,
	name: string,
	look: ClassLook | null,
): ProjectClasses[] {
	const classes = new Map(projects.find((p) => p.project === project)?.classes);
	if (look === null) classes.delete(name);
	else classes.set(name, look);
	const others = projects.filter((p) => p.project !== project);
	return classes.size === 0 ? others : [...others, { project, classes }].slice(-MOST_PROJECTS);
}

/** The classes hidden `raw` keeps (`[[project, [name]]]`), by project. */
function keptHidden(raw: string | null): Map<string, ReadonlySet<string>> {
	const kept = parsed(raw);
	const hidden = new Map<string, ReadonlySet<string>>();
	if (!Array.isArray(kept)) return hidden;
	for (const pair of kept) {
		if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !Array.isArray(pair[1])) continue;
		const names = pair[1].filter((name) => typeof name === 'string');
		if (names.length > 0) hidden.set(pair[0], new Set(names));
	}
	return hidden;
}

type Store = 'localStorage' | 'sessionStorage';

/** What `store` holds under `key`; null where it holds nothing or may not be read. */
function read(store: Store, key: string): string | null {
	try {
		return globalThis[store].getItem(key);
	} catch {
		return null;
	}
}

/** Whether `store` took `value` under `key`: not in a private window, with site data blocked, or past its quota. */
function write(store: Store, key: string, value: unknown): boolean {
	try {
		globalThis[store].setItem(key, JSON.stringify(value));
		return true;
	} catch {
		return false;
	}
}

const NO_LOOKS: ReadonlyMap<string, ClassLook> = new Map();
const NONE_HIDDEN: ReadonlySet<string> = new Set();

export class LabelLookChoice {
	#look = $state.raw<LabelLook>(keptLook(read('localStorage', LOOK_KEY)));
	#projects = $state.raw<readonly ProjectClasses[]>(keptClasses(read('localStorage', CLASS_KEY)));
	#hidden = $state.raw<ReadonlyMap<string, ReadonlySet<string>>>(
		keptHidden(read('sessionStorage', HIDDEN_KEY)),
	);
	/** What is held here newer than it is kept, the last write of it having been refused. */
	readonly #unkept = { look: false, classes: false };

	get look(): LabelLook {
		return this.#look;
	}

	/** Whether anything of the look differs from the default. */
	get changed(): boolean {
		const look = this.#look;
		return (
			look.names !== DEFAULT_LOOK.names ||
			look.without.length > 0 ||
			PARTS.some(
				(name) =>
					look[name].shown !== DEFAULT_LOOK[name].shown ||
					look[name].opacity !== DEFAULT_LOOK[name].opacity,
			)
		);
	}

	/** Show or hide a part, or set how strongly it is drawn. */
	setPart(name: PartName, change: Partial<Part>): void {
		this.#setLook((look) => ({ [name]: { ...look[name], ...change } }));
	}

	/** Show or leave out every shape of a kind. */
	setKind(kind: Kind, shown: boolean): void {
		this.#setLook((look) => {
			const without = look.without.filter((other) => other !== kind);
			return { without: shown ? without : [...without, kind] };
		});
	}

	/** Show a shape of kind `shape` where the look leaves nothing of it to see. */
	show(shape: string): void {
		if (isKind(shape) && this.#look.without.includes(shape)) this.setKind(shape, true);
		const part = SEEN_BY[shape]?.at(-1);
		if (part !== undefined && unseen(shape, this.#look)) this.setPart(part, { shown: true });
	}

	/** Show or hide the names over the shapes. */
	setNames(names: boolean): void {
		this.#setLook(() => ({ names }));
	}

	/** Every part, the names and every kind of shape as they are drawn by default. */
	reset(): void {
		this.#setLook(() => DEFAULT_LOOK);
	}

	/** Change the look as it is kept: another tab may have set another part of it since this one read it. */
	#setLook(change: (look: LabelLook) => Partial<LabelLook>): void {
		const raw = this.#unkept.look ? null : read('localStorage', LOOK_KEY);
		const look = raw === null ? this.#look : keptLook(raw);
		this.#look = { ...look, ...change(look) };
		this.#unkept.look = !write('localStorage', LOOK_KEY, this.#look);
	}

	/** What the person chose of `project`'s classes. */
	classes(project: string): ReadonlyMap<string, ClassLook> {
		return this.#projects.find((p) => p.project === project)?.classes ?? NO_LOOKS;
	}

	/** Set how class `name` of `project` looks: its own colour and opacity again for null. */
	setClass(project: string, name: string, look: ClassLook | null): void {
		// Of the classes as they are kept, for the same reason.
		const raw = this.#unkept.classes ? null : read('localStorage', CLASS_KEY);
		const held = raw === null ? this.#projects : keptClasses(raw);
		const projects = withClass(held, project, name, look);
		this.#projects = projects;
		this.#unkept.classes = !write(
			'localStorage',
			CLASS_KEY,
			projects.map((p) => ({ project: p.project, classes: [...p.classes] })),
		);
	}

	/** The classes of `project` hidden in this tab. */
	hidden(project: string): ReadonlySet<string> {
		return this.#hidden.get(project) ?? NONE_HIDDEN;
	}

	/** Hide class `of` of `project` in this tab, or each of several, or show them again. */
	setHidden(project: string, of: string | ReadonlySet<string>, hidden: boolean): void {
		const names = new Set(this.hidden(project));
		for (const name of typeof of === 'string' ? [of] : of)
			if (hidden) names.add(name);
			else names.delete(name);
		const next = new Map(this.#hidden);
		if (names.size > 0) next.set(project, names);
		else next.delete(project);
		this.#hidden = next;
		write(
			'sessionStorage',
			HIDDEN_KEY,
			[...next].map(([of, held]) => [of, [...held]]),
		);
	}
}

/** The person's choice, one for the app. */
export const labelLook = new LabelLookChoice();
