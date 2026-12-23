import { expect, it } from 'vitest';
import { hueCss } from '#lib/atlas/atlas-colors.ts';
import { NOISE_COLOUR, topicColours } from './topic-colours.ts';

it('a topic has the hue the atlas gives its rank, which the unclustered rows above it do not take', () => {
	const colour = topicColours(['Letters', 'Unlabelled', 'Maps'], 'Unlabelled', true);

	expect(['Letters', 'Maps', 'Unlabelled'].map(colour)).toEqual([
		hueCss(0, true),
		hueCss(1, true),
		NOISE_COLOUR,
	]);
});
