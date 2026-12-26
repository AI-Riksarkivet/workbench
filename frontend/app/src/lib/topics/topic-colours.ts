/**
 * What the Tree's drawings give a topic: the hue the atlas gives a category of the same rank (`hueRgb`), the level's
 * largest topic first, so the treemap and the flow agree. The unclustered rows are grey and take no rank, so showing them
 * changes no topic's hue.
 */
import { cssOf } from '@workbench/gpu/categorical';
import { hueRgb } from '@workbench/atlas/colours';

export const NOISE_COLOUR = 'var(--muted-foreground)';

/** The colour of each of `topics`, the level's broadest, largest first. */
export function topicColours(
	topics: readonly string[],
	noise: string,
	dark: boolean,
): (topic: string) => string {
	const ranked = topics.filter((topic) => topic !== noise);
	const colours = new Map(ranked.map((topic, rank) => [topic, cssOf(hueRgb(rank, dark))]));
	return (topic) => colours.get(topic) ?? NOISE_COLOUR;
}
