/**
 * Which columns a table shows, how wide the reader dragged them and whether its long text wraps: the reader's own choice,
 * kept in this browser. Only what they chose is kept, by the column, so one they never met (a field of another dataset)
 * stands as its table has it.
 *
 * Every access is guarded: where storage is refused a choice lasts the panel.
 */
import * as v from 'valibot';

const Chosen = v.object({
	shown: v.record(v.string(), v.boolean()),
	widths: v.record(v.string(), v.number()),
	wrap: v.boolean(),
});
type Chosen = v.InferOutput<typeof Chosen>;

function kept(storageKey: string): Chosen {
	try {
		return v.parse(Chosen, JSON.parse(localStorage.getItem(storageKey) ?? ''));
	} catch {
		return { shown: {}, widths: {}, wrap: false };
	}
}

export class TableColumns<C extends { key: string }> {
	readonly #storageKey: string;
	readonly #standing: ReadonlySet<string>;
	#chosen: Chosen;
	/** Every column the reader can choose, in the table's order. */
	readonly offered: readonly C[];
	readonly shown = $derived.by(() =>
		this.offered.filter(({ key }) => this.#chosen.shown[key] ?? this.#standing.has(key)),
	);
	readonly shownKeys = $derived(this.shown.map(({ key }) => key));

	/** `standing` are the ones shown until the reader chooses: every one, unless it says which. */
	constructor(
		storageKey: string,
		offered: readonly C[],
		standing: readonly string[] = offered.map(({ key }) => key),
	) {
		this.#storageKey = storageKey;
		this.offered = offered;
		this.#standing = new Set(standing);
		this.#chosen = $state.raw(kept(storageKey));
	}

	get wrap(): boolean {
		return this.#chosen.wrap;
	}
	/** The width the reader dragged `key` to; undefined where it is as wide as it needs. */
	width(key: string): number | undefined {
		return this.#chosen.widths[key];
	}

	toggle(key: string): void {
		this.#choose({ shown: { ...this.#chosen.shown, [key]: !this.shownKeys.includes(key) } });
	}
	/** Holds `key` at `width`, or gives it back the one it needs (null). */
	resize(key: string, width: number | null): void {
		const { [key]: _, ...widths } = this.#chosen.widths;
		this.#choose({ widths: width === null ? widths : { ...widths, [key]: width } });
	}
	wrapText(wrap: boolean): void {
		this.#choose({ wrap });
	}

	#choose(change: Partial<Chosen>): void {
		this.#chosen = { ...this.#chosen, ...change };
		try {
			localStorage.setItem(this.#storageKey, JSON.stringify(this.#chosen));
		} catch {
			// The choice then lasts the panel.
		}
	}
}
