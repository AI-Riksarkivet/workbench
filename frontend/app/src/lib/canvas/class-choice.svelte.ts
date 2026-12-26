/**
 * The choosing of a class from a list of them: what is typed, which branches stand open, and the row the keys are on. The
 * picker over a region or a span, the side panel's list and the Label grid's each hold one, so all are worked alike.
 *
 * A flat list is walked and typed in, its digits picking the first nine. Of a tree the branches stand folded but for the
 * one of the class it starts on, and the only one at the top; Right opens one and Left closes it, and typing finds a class at any level.
 */
import { classRows, foundRows, placesOf, type ClassRow } from '#lib/labels/class-tree.ts';
import { classForKey, type ClassDef } from './classes.ts';

/** What a key did: it chose a class, or moved, narrowed, opened or closed. Null for a key that is no list's. */
export type Chosen = { readonly name: string } | 'moved' | null;

export class ClassChoice {
	readonly #from: () => { classes: readonly ClassDef[]; offered: readonly ClassDef[] };
	#query = $state('');
	#at = $state<string | null>(null);
	#open = $state.raw<ReadonlySet<string>>(new Set());

	/** `from`: the project's classes, and which of them may be chosen here, in the project's order; `on`: the class to
	 *  start on, empty for none; left out where the list is started later. */
	constructor(
		from: () => { classes: readonly ClassDef[]; offered: readonly ClassDef[] },
		on?: string,
	) {
		this.#from = from;
		if (on !== undefined) this.start(on);
	}

	readonly rows = $derived.by<ClassRow<ClassDef>[]>(() => {
		const { classes, offered } = this.#from();
		return this.finding
			? foundRows(classes, offered, this.#query)
			: classRows(classes, offered, this.#open);
	});

	/** Whether the rows are what was typed finds, and no tree. */
	get finding(): boolean {
		return this.#query.trim() !== '';
	}

	/** Whether any row opens: the list is then a tree, for the eye and for a screen reader. */
	readonly tree = $derived(this.rows.some((row) => row.open !== null));

	/** The row the keys are on. */
	readonly at = $derived(
		Math.max(
			0,
			this.rows.findIndex((row) => row.of.name === this.#at),
		),
	);

	/** Each class's digit: its place among those that may be chosen, whatever is shown. */
	readonly digits = $derived.by(
		() =>
			new Map(
				this.#from()
					.offered.slice(0, 9)
					.map((c, i) => [c.name, i + 1]),
			),
	);

	get query(): string {
		return this.#query;
	}
	set query(typed: string) {
		this.#query = typed;
		this.#at = null;
	}

	/** Start on class `name`, its branch open and every other folded, but for a class that alone stands at the top: folded
	 *  it would be a list of one. */
	start(name: string | null | undefined): void {
		this.#query = '';
		const { classes, offered } = this.#from();
		const top = classRows(classes, offered, new Set());
		this.#open = new Set([
			...((name && placesOf(classes).get(name)?.path) || []),
			...(top.length === 1 ? [top[0]!.of.name] : []),
		]);
		this.#at = name ?? null;
	}

	/** Put the keys on class `name`. */
	reach(name: string): void {
		this.#at = name;
	}

	/** Open the branch of `name`, or close it. */
	toggle(name: string): void {
		const open = new Set(this.#open);
		if (!open.delete(name)) open.add(name);
		this.#open = open;
		this.#at = name;
	}

	/** A press on a row: it chooses its class, or opens one that may not be chosen here. */
	press(row: ClassRow<ClassDef>): Chosen {
		if (row.offered) return { name: row.of.name };
		this.toggle(row.of.name);
		return 'moved';
	}

	key(key: string): Chosen {
		const { rows, at } = this;
		if (/^[1-9]$/.test(key) && this.#query === '') {
			const picked = classForKey(this.#from().offered, key);
			return picked ? { name: picked.name } : 'moved';
		}
		const row = rows[at];
		if (key === 'ArrowDown' || key === 'ArrowUp') {
			const next = rows[(at + (key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length];
			if (next) this.#at = next.of.name;
			return 'moved';
		}
		if ((key === 'ArrowRight' || key === 'ArrowLeft') && this.#query === '' && this.tree) {
			if (row) this.#along(row, key === 'ArrowRight');
			return 'moved';
		}
		if (key === 'Enter') return row ? this.press(row) : 'moved';
		if (key === 'Backspace') {
			this.query = this.#query.slice(0, -1);
			return 'moved';
		}
		if (key.length === 1 && key !== ' ') {
			this.query = this.#query + key;
			return 'moved';
		}
		return null;
	}

	/** Right opens a branch, and of an open one goes to its first class; Left closes it, and of any other row goes to the
	 *  class it stands under. */
	#along(row: ClassRow<ClassDef>, right: boolean): void {
		if (row.open === !right) this.toggle(row.of.name);
		else if (right && row.open) this.#at = this.rows[this.at + 1]?.of.name ?? this.#at;
		else if (!right && row.of.parent) this.#at = row.of.parent;
	}
}
