/**
 * Whether the person shows the spectrogram lane, and how it looks (its colour map and the levels drawn as its darkest
 * and its brightest colour), kept beside their appearance choice: in this browser's `localStorage`, under
 * `workbench-spectrogram`, read once as the app loads and written at each change. Every access is guarded: where
 * storage is refused, the choice lasts the page.
 *
 * Hidden, the lane folds to a strip that says so and offers to show it, and its holder asks for no plan: opening a
 * recording then decodes its waveform alone (`docs/design/renderer.md` §5.2).
 */
import { COLOUR_MAPS, DEFAULT_LOOK, type SpectrogramLook } from './spectrogram.ts';

const KEY = 'workbench-spectrogram';
/** The lane's height when shown, and folded. */
const SHOWN_HEIGHT = 96;
const HIDDEN_HEIGHT = 24;
/** The levels a look may name: the cells' scale, from its floor to 0 dB, and at least this far apart. */
const LOWEST_DB = -100;
export const LOOK_GAP_DB = 5;

/** What is kept. */
export interface SpectrogramChoice {
	shown: boolean;
	look: SpectrogramLook;
}

const DEFAULT_CHOICE: SpectrogramChoice = { shown: true, look: DEFAULT_LOOK };

const level = (value: unknown): value is number =>
	typeof value === 'number' && Number.isInteger(value) && value >= LOWEST_DB && value <= 0;

/** The choice `raw` keeps, or the default for what it does not hold or holds no valid value of. */
export function keptChoice(raw: string | null): SpectrogramChoice {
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

class Choice {
	// Two states, so a change of the look reaches nothing that reads whether the lane is shown: its holders read the
	// plan by that alone, and a new read of it would upload every tile again.
	#shown = $state(DEFAULT_CHOICE.shown);
	#look = $state.raw<SpectrogramLook>(DEFAULT_CHOICE.look);

	constructor() {
		try {
			const kept = keptChoice(localStorage.getItem(KEY));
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
		const choice: SpectrogramChoice = { shown: this.#shown, look: this.#look };
		try {
			localStorage.setItem(KEY, JSON.stringify(choice));
		} catch {
			// Storage refused (a private window, blocked site data, a full quota): the choice lasts the page.
		}
	}
}

/** The person's choice, one for the app. */
export const spectrogramChoice = new Choice();
