/**
 * The speakers' colours, shared by every view that draws speaker turns (the player's Speakers tab, the time strip's
 * speaker lane, the labeling canvas's speaker rows), so a speaker is one colour wherever it is drawn.
 *
 * Colour tells apart only as many speakers as it can: the `SPEAKER_HUES` who speak longest each have a hue of their own
 * (`--speaker-1` … in `app.css`, each 3:1 or more against the panel in both modes), and every other speaker is drawn in
 * `--speaker-other`, a neutral, and is told apart by name: on hover and focus, and for the turn at the playhead. A
 * palette that repeated instead would draw the first and the ninth speaker as one block where they meet.
 */
import type { DiarTurns } from '@workbench/explorer-api';
import type { Rgba, StripSpan } from '@workbench/timeline/strip';
import { nearestUnit, type TimeBase } from '@workbench/timeline/time-base';

/** How many speakers have a colour of their own. */
const SPEAKER_HUES = 7;

/** Each speaker's rank by how long they speak, longest first (a tie goes to who spoke first), read from the turns'
 *  columns. */
export function speakerRanks(turns: DiarTurns): Map<string, number> {
	const talk = new Map<string, number>();
	for (let i = 0; i < turns.length; i++) {
		const speaker = turns.speaker[i] ?? '';
		const spoke = Math.max(0, (turns.end[i] ?? 0) - (turns.start[i] ?? 0));
		talk.set(speaker, (talk.get(speaker) ?? 0) + spoke);
	}
	const order = [...talk.keys()].sort((a, b) => (talk.get(b) ?? 0) - (talk.get(a) ?? 0));
	return new Map(order.map((speaker, rank) => [speaker, rank]));
}

/** The custom property holding the colour of the speaker of `rank`: their own, or the other speakers'. */
export const speakerToken = (rank: number): string =>
	rank >= 0 && rank < SPEAKER_HUES ? `--speaker-${rank + 1}` : '--speaker-other';

/** The turns as spans of one strip row, each named for its speaker and coloured by `colourOf` its speaker's token. */
export function speakerSpans(
	turns: DiarTurns,
	colourOf: (token: string) => Rgba,
	base: TimeBase,
): StripSpan[] {
	const ranks = speakerRanks(turns);
	return Array.from({ length: turns.length }, (_, i) => {
		const speaker = turns.speaker[i] ?? '';
		return {
			key: `turn:${i}`,
			start: nearestUnit(turns.start[i] ?? 0, base),
			end: nearestUnit(turns.end[i] ?? 0, base),
			colour: colourOf(speakerToken(ranks.get(speaker) ?? -1)),
			label: speaker,
		};
	});
}
