/**
 * A film's tracks as one row of the time strip (`@workbench/timeline`): their keyframes, or one track's life. Pure; the
 * caller resolves the colours.
 */
import type { Rgba, StripMarker, StripSpan } from '@workbench/timeline/strip';
import { presence, type Track } from './tracks.ts';

/** The colour of a label whose class has none, and of the moment a track leaves the picture. */
export const UNCLASSED = '#64748b';

/** What a track's moments are called on the strip. */
export const KEYFRAMES = ['keyframe', 'keyframes'] as const;

/** A track's life as spans, up to unit `end`, each `pick`ed as the caller says. */
export const lifeOf = (track: Track, end: number, colour: Rgba, pick?: number): StripSpan[] =>
	presence(track, end).map((p, i) => ({
		key: `${track.group}:${i}`,
		start: p.start,
		end: p.end,
		colour,
		...(pick === undefined ? {} : { pick }),
	}));

/** Every track's keyframes as ticks, each in its track's colour, one that leaves the picture in `gone`. */
export const keyframeTicks = (
	tracks: readonly Track[],
	colourOf: (track: Track) => Rgba,
	gone: Rgba,
): StripMarker[] =>
	tracks.flatMap((track) => {
		const colour = colourOf(track);
		return track.keyframes.map((k) => ({
			key: k.id,
			t: k.t,
			colour: k.outside ? gone : colour,
			tick: true,
		}));
	});
