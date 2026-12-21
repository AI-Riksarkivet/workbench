import type { Page } from '@playwright/test';
import { Binary, Bool, Float64, Int32, Int64, Utf8 } from 'apache-arrow';
import { answerBytes, tableOf } from './arrow-answer';
import { serveRecording } from './recording';
import { serveSpectrogram } from './spectrogram';

// A three-hour recording for the specs and the readings that need hours of sound: its waveform as the viewer answers
// one (`viewer.services.waveform.peaks_table`), generated here, and a real WAV of that length for the element. No
// dataset holds it: it is routed over whatever recording the page opens.

const ARROW = 'application/vnd.apache.arrow.stream';

/** The recording: three hours at 3 kHz (`serveRecording`'s rate for a long one), the viewer's most buckets
 *  (`workbench.derived_media.MAX_BUCKETS`), so 90 samples a bucket: what `derive` answers for it, the fewest samples a
 *  bucket that keep three hours within that many buckets. */
export const LONG_RECORDING = {
	seconds: 10_800,
	sampleRate: 3_000,
	samplesPerBucket: 90,
	buckets: 360_000,
} as const;

/** A number in [0, 1) from `i`, the same on every run (a 32-bit mix). */
function noise(i: number): number {
	let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
	x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
	return ((x ^ (x >>> 16)) >>> 0) / 2 ** 32;
}

/** The recording's levels, three bytes a bucket: speech-like, each bucket's peaks its own (so a bucket drawn in
 *  another's place shows), in phrases of a few seconds with silence between, the RMS under the peaks. */
function longLevels(): Uint8Array {
	const { buckets } = LONG_RECORDING;
	const levels = new Uint8Array(buckets * 3);
	for (let i = 0; i < buckets; i += 1) {
		const phrase = Math.floor(i / 160);
		const loud = noise(phrase) < 0.25 ? 0 : 0.35 + 0.6 * noise(phrase + 7_000_000);
		const neg = Math.round(255 * loud * (0.55 + 0.45 * noise(i)));
		const pos = Math.round(255 * loud * (0.55 + 0.45 * noise(i + 1_000_000)));
		levels[i * 3] = neg;
		levels[i * 3 + 1] = pos;
		levels[i * 3 + 2] = Math.round(Math.min(neg, pos) * 0.7);
	}
	return levels;
}

/** A waveform that covers less than its recording: the sound's first `after` seconds, because the decode stopped at
 *  its time bound there (`cut: 'time'`) or because the sound itself ends there, under a picture that goes on (`null`). */
export interface ShortWaveform {
	after: number;
	cut: 'time' | null;
}

/** The recording's waveform as the viewer's peaks door answers it; with `short`, the buckets up to there, and why
 *  there are no more where the decode was cut; `'silent'`, as the viewer answers media that holds no sound. */
function longPeaks(short: ShortWaveform | 'silent' | null): Uint8Array {
	return peaksOf(LONG_RECORDING.seconds, short);
}

/** The waveform the viewer answers for media of `seconds` that holds no sound stream. */
export function noSoundPeaks(seconds: number): Uint8Array {
	return peaksOf(seconds, 'silent');
}

function peaksOf(seconds: number, short: ShortWaveform | 'silent' | null): Uint8Array {
	const sound = short !== 'silent';
	const sampleRate = sound ? LONG_RECORDING.sampleRate : 0;
	const samplesPerBucket = sound ? LONG_RECORDING.samplesPerBucket : 0;
	const cut = short !== 'silent' && short !== null ? short.cut : null;
	const decoded = sound ? (short?.after ?? seconds) : 0;
	const levels = sound
		? longLevels().subarray(0, Math.ceil((decoded * sampleRate) / samplesPerBucket) * 3)
		: new Uint8Array(0);
	return answerBytes(
		tableOf(
			[
				{
					duration: seconds,
					decoded,
					sample_rate: sampleRate,
					samples_per_bucket: BigInt(samplesPerBucket),
					audio: sound,
					floor_db: -60,
					cut,
					levels,
				},
			],
			{
				types: {
					duration: new Float64(),
					decoded: new Float64(),
					sample_rate: new Int32(),
					samples_per_bucket: new Int64(),
					audio: new Bool(),
					floor_db: new Float64(),
					cut: new Utf8(),
					levels: new Binary(),
				},
			},
		),
	);
}

/** Every recording the page opens is the three-hour one: its media a WAV of that length, served in ranges, and its
 *  waveform the generated one, whole, `short`, or the answer of media with no sound. */
export async function serveLongRecording(
	page: Page,
	short: ShortWaveform | 'silent' | null = null,
): Promise<void> {
	await serveRecording(page, LONG_RECORDING.seconds);
	const peaks = Buffer.from(longPeaks(short));
	await page.route(
		/\/api\/viewer\/api\/datasets\/[^/?]*\/documents\/[^/?]*\/peaks(\?.*)?$/,
		(route) => route.fulfill({ body: peaks, contentType: ARROW }),
	);
	// Its spectrogram, every cell at the floor (a spec reading the lane's own pixels serves its own over it).
	await serveSpectrogram(
		page,
		{
			seconds: LONG_RECORDING.seconds,
			sampleRate: LONG_RECORDING.sampleRate,
			audio: short !== 'silent',
		},
		() => 0,
	);
}

/** A speaker's turn, in seconds. */
export interface Turn {
	speaker_label: string;
	start: number;
	end: number;
}

/** Fifty thousand turns over the recording, and one more: five runs of 10,000 turns of 0.18 s, five minutes of nobody
 *  between two runs, then one turn of 20 ms alone at 2 h 55 min. */
export function crowdedTurns(): Turn[] {
	const turns: Turn[] = [];
	for (let run = 0; run < 5; run += 1)
		for (let i = 0; i < 10_000; i += 1)
			turns.push({
				speaker_label: i % 2 === 0 ? 'Speaker A' : 'Speaker B',
				start: run * 2100 + i * 0.18,
				end: run * 2100 + (i + 1) * 0.18,
			});
	turns.push({ speaker_label: 'Speaker C', start: 10_500, end: 10_500.02 });
	return turns;
}

/** The speaker turns of every recording the page opens are `turns`, answered as the viewer answers them. */
export async function serveTurns(page: Page, turns: readonly Turn[]): Promise<void> {
	const body = Buffer.from(
		answerBytes(
			tableOf(
				turns.map((turn, i) => ({ turn_id: BigInt(i), ...turn })),
				{ metadata: { built: 'true', doc_id: 'doc' } },
			),
		),
	);
	await page.route('**/api/viewer/api/diarization/*', (route) =>
		route.fulfill({ body, contentType: ARROW }),
	);
}
