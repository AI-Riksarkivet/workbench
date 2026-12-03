/**
 * The speakers' colours, shared by every view that draws speaker turns (the player's Speakers tab, the time strip's
 * speaker lane, the labeling canvas's speaker rows), so a speaker is one colour wherever it is drawn.
 *
 * Colour tells apart only as many speakers as it can: the `SPEAKER_HUES` who speak longest each have a hue of their own
 * (`--speaker-1` … in `app.css`, each 3:1 or more against the panel in both modes), and every other speaker is drawn in
 * `--speaker-other`, a neutral, and is told apart by name: on hover and focus, and for the turn at the playhead. A
 * palette that repeated instead would draw the first and the ninth speaker as one block where they meet.
 */
import type { Rgba, StripSpan } from './strip.ts';

/** How many speakers have a colour of their own. */
const SPEAKER_HUES = 7;

/** Each speaker's rank by how long they speak, longest first (a tie goes to who spoke first). */
export function speakerRanks(
	turns: readonly { speaker: string; start: number; end: number }[],
): Map<string, number> {
	const talk = new Map<string, number>();
	for (const t of turns)
		talk.set(t.speaker, (talk.get(t.speaker) ?? 0) + Math.max(0, t.end - t.start));
	const order = [...talk.keys()].sort((a, b) => (talk.get(b) ?? 0) - (talk.get(a) ?? 0));
	return new Map(order.map((speaker, rank) => [speaker, rank]));
}

/** The custom property holding the colour of the speaker of `rank`: their own, or the other speakers'. */
export const speakerToken = (rank: number): string =>
	rank >= 0 && rank < SPEAKER_HUES ? `--speaker-${rank + 1}` : '--speaker-other';

/** The turns as spans of one strip row, each named for its speaker and coloured by `colourOf` its speaker's token. */
export function speakerSpans(
	turns: readonly { speaker: string; start: number; end: number }[],
	colourOf: (token: string) => Rgba,
): StripSpan[] {
	const ranks = speakerRanks(turns);
	return turns.map((t, i) => ({
		key: `turn:${i}`,
		start: t.start,
		end: t.end,
		colour: colourOf(speakerToken(ranks.get(t.speaker) ?? -1)),
		label: t.speaker,
	}));
}
