/** The colours of a graph's types, which one graph has alone or several share. */
import { CATEGORICAL, GREY, hexToRgb, type Rgb } from '@workbench/gpu/categorical';
import { typesMet, typeSlots, type OwnHue } from './type-icons.ts';

/** The types of the nodes drawn, in the order they were met, which they take their colours in: given to several graphs, a
 *  type has one colour in all of them. */
export class TypesMet {
	#list = $state.raw<readonly string[]>([]);
	readonly #own: OwnHue;
	readonly #slots = $derived.by(() => typeSlots(this.#list, this.#own));

	/** `own` gives the types the app knows a hue of their own (0 to 6), which each has where it is free. */
	constructor(own: OwnHue = () => undefined) {
		this.#own = own;
	}

	get list(): readonly string[] {
		return this.#list;
	}
	/** Forget those met, and begin with `types`. */
	start(types: readonly string[] = []): void {
		this.#list = typesMet([], types, this.#own);
	}
	/** Nodes of `types` are drawn, an entry a node. */
	meet(types: readonly string[]): void {
		this.#list = typesMet(this.#list, types, this.#own);
	}

	/** What `type` is drawn in for the page's mode: its slot's hue, or grey for one past them. */
	colourOf(type: string, dark: boolean): Rgb {
		const mode = dark ? 'dark' : 'light';
		return CATEGORICAL[mode][this.#slots.get(type) ?? -1] ?? hexToRgb(GREY[mode]);
	}
}
