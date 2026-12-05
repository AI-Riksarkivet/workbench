import { describe, expect, it } from 'vitest';
import { RECT_FLOATS } from '#lib/gpu/rects.ts';
import { speakerSpans } from './speakers.ts';
import { stripRects, type Rgba, type StripColours } from './strip.ts';

const grey: Rgba = [0.5, 0.5, 0.5, 1];
const COLOURS: StripColours = {
	wave: grey,
	waveRms: grey,
	waveCut: grey,
	baseline: grey,
	lane: grey,
	tick: grey,
	playhead: grey,
	selection: grey,
	parts: [grey, grey],
};

describe('a row of speaker turns', () => {
	// Nine speakers, S0 to S8, each speaking one second straight after the one before: more speakers than hues.
	const speaker = Array.from({ length: 9 }, (_, i) => `S${i}`);
	const turns = {
		length: 9,
		speaker,
		start: Float64Array.from(speaker, (_, i) => i),
		end: Float64Array.from(speaker, (_, i) => i + 1),
	};
	// A stand-in palette: each token a red channel of its own, from 10 up, so the token a span was given reads back.
	const tokens: string[] = [];
	const spans = speakerSpans(turns, (token) => {
		if (!tokens.includes(token)) tokens.push(token);
		return [10 + tokens.indexOf(token), 0, 0, 1];
	});
	const tokenOf = (i: number) => tokens[(spans[i]?.colour?.[0] ?? 0) - 10];

	it('gives the seven who speak longest a hue each, names every turn, and draws the rest as the other speakers', () => {
		expect(spans.map((_, i) => tokenOf(i))).toEqual([
			'--speaker-1',
			'--speaker-2',
			'--speaker-3',
			'--speaker-4',
			'--speaker-5',
			'--speaker-6',
			'--speaker-7',
			'--speaker-other',
			'--speaker-other',
		]);
		expect(spans.map((s) => s.label)).toEqual(speaker);
	});

	it('leaves the panel between every two turns that meet, so S7 and S8 in one colour stay two', () => {
		const { rects, count } = stripRects({
			view: { start: 0, end: 9 },
			width: 900,
			rows: [{ id: 'speakers', label: 'Speakers', height: 16, turns: true, spans }],
			waveform: null,
			wave: 0,
			colours: COLOURS,
		});
		// The row's fills: drawn in the spans' own colours, whose red the stand-in palette puts at 10 and above.
		const fills: [number, number][] = [];
		for (let r = 0; r < count; r += 1) {
			const at = r * RECT_FLOATS;
			if ((rects[at + 4] ?? 0) > 1) fills.push([rects[at] ?? 0, rects[at + 2] ?? 0]);
		}
		expect(fills).toHaveLength(9);
		for (let i = 1; i < fills.length; i += 1)
			expect((fills[i]?.[0] ?? 0) - (fills[i - 1]?.[1] ?? 0)).toBeGreaterThanOrEqual(1);
	});
});
