import type { Page, Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { Binary, Bool, Float64, Int32, Int64, Utf8 } from 'apache-arrow';
import { answerBytes, likeTable, rowsOf, tableOf, tablesOf } from './arrow-answer';
import { serveSpectrogram } from './spectrogram';

const ARROW = 'application/vnd.apache.arrow.stream';

// A real recording for the specs that play one: the stand-in viewer's signed links serve pictures, and an element
// handed a picture fails to decode it.

/** A silent mono WAV, `seconds` long, at `rate` Hz: a real recording for the element to play. */
function silentWav(seconds: number, rate: number): Buffer {
	const data = rate * seconds * 2;
	const wav = Buffer.alloc(44 + data);
	wav.write('RIFF', 0);
	wav.writeUInt32LE(36 + data, 4);
	wav.write('WAVEfmt ', 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(rate, 24);
	wav.writeUInt32LE(rate * 2, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write('data', 36);
	wav.writeUInt32LE(data, 40);
	return wav;
}

/** A route that answers `body` in the byte ranges the element asks for, as a media server does, so it can seek. */
function inRanges(body: Buffer, contentType: string): (route: Route) => Promise<void> {
	return (route) => {
		const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] ?? '');
		if (!range) return route.fulfill({ body, contentType, headers: { 'accept-ranges': 'bytes' } });
		const from = Number(range[1]);
		const to = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
		return route.fulfill({
			status: 206,
			body: body.subarray(from, to + 1),
			contentType,
			headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${body.length}` },
		});
	};
}

/** Every signed link on the page serves a silent WAV, thirty seconds long unless `seconds` says otherwise, in the byte
 *  ranges the element asks for, as a media server does, so it can seek. A long one is sampled at 3 kHz, the least a
 *  browser plays, so an hour is 22 MB. */
export async function serveRecording(page: Page, seconds = 30): Promise<void> {
	const wav = silentWav(seconds, seconds > 60 ? 3000 : 8000);
	await page.route('**/api/viewer/api/signed-media/*', inRanges(wav, 'audio/wav'));
}

/** A recording that states less than it plays: an AAC MP4 whose one stream starts 2 s in and holds 3 s of sound, a
 *  1 kHz tone for its first half second (written by PyAV: `pts` from 2 s at 48 kHz, mono). Measured in Chromium 159,
 *  its element states 3.03 s, more only as it plays or seeks further, and plays to 4.99 s; `derive` answers 5.008 s. */
export const LATE_SOUND = {
	length: 5.008,
	sampleRate: 8000,
	samplesPerBucket: 80,
} as const;

/** The waveform of a recording `length` seconds long as the viewer answers it, loud from 2 s to 2.5 s and quiet before
 *  and after: the late recording's, whose tone is there. */
function peaksOf(length: number, sampleRate: number, samplesPerBucket: number): Uint8Array {
	const buckets = Math.ceil((length * sampleRate) / samplesPerBucket);
	const levels = new Uint8Array(buckets * 3);
	for (let i = 0; i < buckets; i += 1) {
		const at = (i * samplesPerBucket) / sampleRate;
		const loud = at >= 2 && at < 2.5;
		levels.set(loud ? [230, 230, 200] : [10, 10, 6], i * 3);
	}
	return answerBytes(
		tableOf(
			[
				{
					duration: length,
					decoded: length,
					sample_rate: sampleRate,
					samples_per_bucket: BigInt(samplesPerBucket),
					audio: true,
					floor_db: -60,
					cut: null,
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

/** Every signed link on the page serves the late recording, in the byte ranges the element asks for, and every
 *  waveform is its own, answered once `answered` settles (at once without it). */
export async function serveLateSound(page: Page, answered?: Promise<void>): Promise<void> {
	const sound = readFileSync(new URL('./late-sound.mp4', import.meta.url));
	await page.route('**/api/viewer/api/signed-media/*', inRanges(sound, 'audio/mp4'));
	const peaks = Buffer.from(
		peaksOf(LATE_SOUND.length, LATE_SOUND.sampleRate, LATE_SOUND.samplesPerBucket),
	);
	await page.route(
		/\/api\/viewer\/api\/datasets\/[^/?]*\/documents\/peaks(\?.*)?$/,
		async (route) => {
			await answered;
			await route.fulfill({ body: peaks, contentType: ARROW });
		},
	);
}

/** The page's media elements refuse to play, as a browser refuses media that may not play on its own: a `play()` is
 *  rejected with `NotAllowedError` and the element stays paused, so it reads its stream only as far as a seek asks. */
export async function refusePlay(page: Page): Promise<void> {
	await page.addInitScript(() => {
		HTMLMediaElement.prototype.play = () =>
			Promise.reject(new DOMException('play() is refused here', 'NotAllowedError'));
	});
}

/** The demo's film as the viewer served it (`seeded-answers.json`): six seconds of real VP8 frames. */
export function seededFilm(): Buffer {
	const recorded = JSON.parse(
		readFileSync(new URL('./seeded-answers.json', import.meta.url), 'utf8'),
	) as Record<string, { bytes?: string }>;
	return Buffer.from(recorded['/__media/f1a07c3e9d2b4e68']?.bytes ?? '', 'base64');
}

/** The film with its header's Duration (EBML id 0x4489, an 8-byte float in TimecodeScale units: milliseconds) set to
 *  `seconds`: the element reads the length from the header, so the film plays its six seconds of frames as a recording
 *  of any length, the same bytes on every run. */
function filmLasting(seconds: number): Buffer {
	const film = Buffer.from(seededFilm());
	const at = film.indexOf(Buffer.from([0x44, 0x89, 0x88]));
	if (at < 0) throw new Error('the film has no 8-byte Duration');
	film.writeDoubleBE(seconds * 1000, at + 3);
	return film;
}

/** Every signed link the element asks for in byte ranges serves the demo's film, said to last `seconds`; a picture's
 *  link (a row's thumbnail, which asks for no range) is the stand-in's. Registered after `serveRecording`, it wins. */
export async function serveFilm(page: Page, seconds: number): Promise<void> {
	const film = filmLasting(seconds);
	await page.route('**/api/viewer/api/signed-media/*', (route) => {
		const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] ?? '');
		if (!range) return route.fallback();
		const from = Number(range[1]);
		const to = range[2] ? Math.min(Number(range[2]), film.length - 1) : film.length - 1;
		return route.fulfill({
			status: 206,
			body: film.subarray(from, to + 1),
			contentType: 'video/webm',
			headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${film.length}` },
		});
	});
}

/** Each word of a line, timed evenly across it, with the space before it as the aligner writes it. */
function timedWords(text: string, start: number, end: number) {
	const words = text.split(' ');
	const step = (end - start) / words.length;
	return words.map((word, i) => ({
		text: i === 0 ? word : ` ${word}`,
		start: start + i * step,
		end: start + (i + 1) * step,
	}));
}

/** The stand-in's letters as a timed recording (or video): each chunk a three-second segment, its
 *  text one aligned line (`lines` replaces a chunk's text), and the media a real WAV. A task's row, read by its key
 *  (`/api/atlas/chunks/by-key`), and a search's hits are timed by the same rule: their document's chunk `i` from `3i` to
 *  `3i + 3` seconds. */
export async function asRecording(
	page: Page,
	kind: 'audio' | 'video',
	lines: Record<number, string> = {},
	seconds = 30,
	capabilities: Record<string, string> = {},
): Promise<void> {
	await page.route(/\/api\/viewer\/api\/datasets\/[^/]+\/descriptor(\?|$)/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		body.declared.document.kind = kind;
		body.declared.time = { start: 'start', end: 'end' };
		// A detail its writer calls by a word the player has for a fact of its own.
		body.declared.display.metadata = [{ field: 'collection', label: 'Caption' }];
		body.declared.capabilities = {
			...body.declared.capabilities,
			alignments: 'chunks.alignments',
			...capabilities,
		};
		await route.fulfill({ response: answer, json: body });
	});
	// A document's rows are found, then fetched as chunks: each chunk's rows (`/doc-chunks/<chunk>`), its first at
	// `start` of the document's rows, are made timed; the manifest passes as it is.
	await page.route(/\/api\/viewer\/api\/doc-chunks\/[0-9a-f]{32}\?/, async (route) => {
		const answer = await route.fetch();
		const [chunks] = tablesOf(new Uint8Array(await answer.body()));
		if (!chunks) return route.fulfill({ response: answer });
		const first = Number(new URL(route.request().url()).searchParams.get('start') ?? 0);
		// Each chunk a timed segment with its alignments, as a dataset's JSON alignments column holds them.
		const timed = rowsOf(chunks).map((chunk, at) => {
			const i = first + at;
			const text = lines[i] ?? String(chunk.text ?? '');
			const [start, end] = [i * 3, i * 3 + 3];
			return {
				...chunk,
				text,
				start,
				end,
				alignments: JSON.stringify([{ start, end, text, words: timedWords(text, start, end) }]),
			};
		});
		await route.fulfill({
			response: answer,
			body: Buffer.from(answerBytes(likeTable(chunks, timed))),
			contentType: ARROW,
		});
	});
	const timedRows = async (route: Route): Promise<void> => {
		const answer = await route.fetch();
		const [rows] = tablesOf(new Uint8Array(await answer.body()));
		if (!rows) return route.fulfill({ response: answer });
		const timed = rowsOf(rows).map((row) => {
			const i = Number(row.chunk_id);
			return { ...row, start: i * 3, end: i * 3 + 3 };
		});
		await route.fulfill({
			response: answer,
			body: Buffer.from(answerBytes(likeTable(rows, timed))),
			contentType: ARROW,
		});
	};
	await page.route('**/api/viewer/api/atlas/chunks/by-key*', timedRows);
	await page.route('**/api/search/api/search?*', timedRows);
	await serveRecording(page, seconds);
	// A recording's spectrogram: of its length, every cell at the floor, so its lane is one colour.
	if (kind === 'audio')
		await serveSpectrogram(
			page,
			{ seconds, sampleRate: seconds > 60 ? 3000 : 8000, audio: true },
			() => 0,
		);
	// Its waveform is as long as it is, as the viewer's is: a length of its own would be the strip's until the element
	// says another (`mediaLength`). Its buckets are a millisecond, or as many as `derive` answers at the most.
	const rate = seconds > 60 ? 3000 : 8000;
	const perBucket = Math.max(rate / 1000, Math.ceil((seconds * rate) / 360_000));
	const peaks = Buffer.from(peaksOf(seconds, rate, perBucket));
	await page.route(/\/api\/viewer\/api\/datasets\/[^/?]*\/documents\/peaks(\?.*)?$/, (route) =>
		route.fulfill({ body: peaks, contentType: ARROW }),
	);
}
