import { keycaps, pressed } from '@workbench/keys';
import { EVERYWHERE } from './shortcuts.svelte.ts';

/** The command palette's keys, as the header's button shows them: the platform's own modifier. */
export const PALETTE_KEYS = keycaps(EVERYWHERE.palette.press[0]).join(' ');

/** Whether `e` asks for the palette. */
export const asksForPalette = (e: KeyboardEvent): boolean =>
	!e.shiftKey && pressed(e, EVERYWHERE.palette);

/** The places whose name or detail (an id, an address) holds every word of `term`, in the order given, those whose name
 *  starts with the term first. */
export function matching<P extends { name: string; detail?: string }>(
	places: readonly P[],
	term: string,
): P[] {
	const asked = term.trim().toLowerCase();
	const words = asked.split(/\s+/).filter(Boolean);
	const kept = places.filter((place) => {
		const said = `${place.name} ${place.detail ?? ''}`.toLowerCase();
		return words.every((word) => said.includes(word));
	});
	if (asked === '') return kept;
	const first = kept.filter((p) => p.name.toLowerCase().startsWith(asked));
	return [...first, ...kept.filter((p) => !first.includes(p))];
}
