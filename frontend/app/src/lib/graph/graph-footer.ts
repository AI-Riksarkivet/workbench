/** What a panel that draws a graph says of it in its footer. Pure. */
import { counted } from '#lib/words.ts';
import type { Cut } from '#lib/dock/panel-footer.ts';

/** How much of a graph is drawn, as a panel's footer says it. */
export const drawnWords = (entities: number, relationships: number): string =>
	`${counted(entities, 'entity', 'entities')} and ${counted(relationships, 'relationship')}`;

/** The neighbours the nodes expanded have past those added, as a panel's footer says them. */
export function unshownCut(unshown: readonly { name: string; more: number }[]): Cut | null {
	if (unshown.length === 0) return null;
	const each = unshown.map(
		({ name, more }) =>
			`${more.toLocaleString()} more ${more === 1 ? 'relates' : 'relate'} to ${name}`,
	);
	return {
		text: `${counted(
			unshown.reduce((sum, { more }) => sum + more, 0),
			'neighbour',
		)} not shown`,
		detail: `Expanding a node adds the most related to it: ${each.join(', ')}.`,
	};
}
