import { describe, expect, it } from 'vitest';
import { speakerSpans } from './speakers.ts';
import { MICROSECONDS } from '@workbench/timeline/time-base';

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
	const spans = speakerSpans(
		turns,
		(token) => {
			if (!tokens.includes(token)) tokens.push(token);
			return [10 + tokens.indexOf(token), 0, 0, 1];
		},
		MICROSECONDS,
	);
	const tokenOf = (i: number) => tokens[(spans[i]?.colour?.[0] ?? 0) - 10];

	it('gives the seven who speak longest a hue each, names every turn, draws the rest as the other speakers, and times each turn in the strip’s units', () => {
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
		expect(spans.slice(0, 2).map((s) => [s.start, s.end])).toEqual([
			[0, 1_000_000],
			[1_000_000, 2_000_000],
		]);
	});
});
