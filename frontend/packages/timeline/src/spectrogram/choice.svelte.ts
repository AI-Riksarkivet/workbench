/**
 * Whether the person shows the spectrogram lane, and how it looks (its colour map and the levels drawn as its darkest
 * and its brightest colour), kept in this browser's `localStorage` under the app's own name for it, read once and
 * written at each change. Every access is guarded: where storage is refused, the choice lasts the page.
 *
 * Hidden, the lane folds to a strip that says so and offers to show it, and its holder asks for no plan: opening a
 * recording then decodes its waveform alone (`docs/design/renderer.md` §5.2).
 */
import { COLOUR_MAPS, DEFAULT_LOOK, type SpectrogramLook } from './spectrogram.ts';

/** The lane's height when shown, and folded. */
const SHOWN_HEIGHT = 96;
const HIDDEN_HEIGHT = 24;
/** The levels a look may name: the cells' scale, from its floor to 0 dB, and at least this far apart. */
const LOWEST_DB = -100;
export const LOOK_GAP_DB = 5;

/** What is kept. */
interface Kept {
	shown: boolean;
	look: SpectrogramLook;
}

const DEFAULT_CHOICE: Kept = { shown: true, look: DEFAULT_LOOK };

const level = (value: unknown): value is number =>
	typeof value === 'number' && Number.isInteger(value) && value >= LOWEST_DB && value <= 0;

/** The choice `raw` keeps, or the default for what it does not hold or holds no valid value of. */
export function keptChoice(raw: string | null): Kept {
	let kept: unknown;
	try {
		kept = raw === null ? null : JSON.parse(raw);
	} catch {
		return DEFAULT_CHOICE;
	}
	if (typeof kept !== 'object' || kept === null) return DEFAULT_CHOICE;
	const { shown, look } = kept as { shown?: unknown; look?: unknown };
	const { map, floorDb, ceilingDb } = (typeof look === 'object' && look !== null ? look : {}) as {
		map?: unknown;
		floorDb?: unknown;
		ceilingDb?: unknown;
	};
	const valid =
		typeof map === 'string' &&
		COLOUR_MAPS.some(({ id }) => id === map) &&
		level(floorDb) &&
		level(ceilingDb) &&
		ceilingDb - floorDb >= LOOK_GAP_DB;
	return {
		shown: typeof shown === 'boolean' ? shown : DEFAULT_CHOICE.shown,
		look: valid ? { map, floorDb, ceilingDb } : DEFAULT_LOOK,
	};
}

export class SpectrogramChoice {
	// Two states, so a change of the look reaches nothing that reads whether the lane is shown: its holders read the
	// plan by that alone, and a new read of it would upload every tile again.
	#shown = $state(DEFAULT_CHOICE.shown);
	#look = $state.raw<SpectrogramLook>(DEFAULT_CHOICE.look);

	readonly #key: string | null;

	/** The choice kept in `localStorage` under `key`, or, without one, for as long as this lives. */
	constructor(key: string | null = null) {
		this.#key = key;
		if (key === null) return;
		try {
			const kept = keptChoice(localStorage.getItem(key));
			this.#shown = kept.shown;
			this.#look = kept.look;
		} catch {
			// Storage refused, or none: the default, for the page.
		}
	}

	get shown(): boolean {
		return this.#shown;
	}

	set shown(shown: boolean) {
		this.#shown = shown;
		this.#keep();
	}

	get look(): SpectrogramLook {
		return this.#look;
	}

	set look(look: SpectrogramLook) {
		this.#look = look;
		this.#keep();
	}

	/** The lane's height for a recording that has one: shown, or folded. */
	get height(): number {
		return this.#shown ? SHOWN_HEIGHT : HIDDEN_HEIGHT;
	}

	/** The look back to the default. */
	reset(): void {
		this.look = DEFAULT_LOOK;
	}

	#keep(): void {
		if (this.#key === null) return;
		const choice: Kept = { shown: this.#shown, look: this.#look };
		try {
			localStorage.setItem(this.#key, JSON.stringify(choice));
		} catch {
			// Storage refused (a private window, blocked site data, a full quota): the choice lasts the page.
		}
	}
}
