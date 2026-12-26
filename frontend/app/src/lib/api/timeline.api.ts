/**
 * A document's time as the viewer answers it, for a canvas over its recording or video: its waveform
 * (`GET /api/datasets/{id}/documents/peaks`, `viewer.services.waveform`, decoded by `derive`), built into its zoom
 * levels here, its spectrogram's plan and tiles (`.../spectrogram`, `.../spectrogram/{level}/{tile}`,
 * `viewer.services.spectrogram`, built by `derive`), its parts (`/api/doc-chunks`, found then fetched as chunks) and its
 * speaker turns (`/api/diarization`), each asked by the document's key in the query (`key=`). Each names its dataset
 * itself rather than the explorer's active one, so a canvas reads the task's own dataset whatever page was open before.
 * Read as the person.
 */
import * as v from 'valibot';
import { ApiError, getDocChunks, turnsOf, type DiarTurns } from '@workbench/explorer-api';
import type { Rows } from '@workbench/arrow/rows';
import { peaksOf, waveformOf, type Waveform } from '#lib/media/time/waveform/peaks.ts';
import {
	planOf,
	tileOf,
	type SpectrogramPlan,
	type SpectrogramTile,
} from '#lib/media/time/spectrogram/spectrogram.ts';
import { stored } from '#lib/reads.svelte.ts';
import { answerEntry, readBytes, type ApiResult } from './client.ts';
import { serviceUrl } from './services.ts';

const enc = encodeURIComponent;

/** How long a waveform is waited for: longer than the viewer waits for `derive` (`viewer.services.waveform`
 *  `DERIVE_SECONDS`, 160 s: the decode's own deadline of 120 s and `derive`'s kill at 150 s, with room for the answer),
 *  so the viewer's own answer, a waveform or its reason, always reaches the page; past a plain read's 8 s. A five-hour
 *  film's waveform took 18 s, measured 2026-11-29. */
const PEAKS_WAIT_MS = 170_000;

/** The waveform of `docId`'s sound in `dataset`, or the viewer's reason there is none. */
export const documentPeaks = stored(
	v.object({ dataset: v.string(), docId: v.string() }),
	async ({ dataset, docId }): Promise<ApiResult<Waveform>> => {
		const url = serviceUrl(
			'viewer',
			`/api/datasets/${enc(dataset)}/documents/peaks?key=${enc(docId)}`,
		);
		const answer = await readBytes(url, 'the viewer', { timeoutMs: PEAKS_WAIT_MS });
		if (!answer.ok) return answer;
		const entry = answerEntry('peaks', url, answer.data);
		const waveform = entry.derive('waveform', ({ rows }) => {
			const peaks = peaksOf(rows);
			return peaks ? waveformOf(peaks) : null;
		});
		return waveform
			? { ok: true, data: waveform }
			: { ok: false, status: 502, detail: 'the viewer answered a waveform without its levels' };
	},
);

/** The plan of `docId`'s spectrogram in `dataset`, or the viewer's reason there is none: built by `derive` in one pass
 *  over the recording, as long as the waveform may take. */
export const documentSpectrogram = stored(
	v.object({ dataset: v.string(), docId: v.string() }),
	async ({ dataset, docId }): Promise<ApiResult<SpectrogramPlan>> => {
		const url = serviceUrl(
			'viewer',
			`/api/datasets/${enc(dataset)}/documents/spectrogram?key=${enc(docId)}`,
		);
		const answer = await readBytes(url, 'the viewer', { timeoutMs: PEAKS_WAIT_MS });
		if (!answer.ok) return answer;
		const plan = answerEntry('spectrogram', url, answer.data).derive('plan', ({ rows }) =>
			planOf(rows),
		);
		return plan
			? { ok: true, data: plan }
			: { ok: false, status: 502, detail: 'the viewer answered a spectrogram without its plan' };
	},
);

/** Tile `tile` of level `level` of `docId`'s spectrogram in `dataset`: a coarse one is cut from what the viewer keeps,
 *  a finer one built by `derive` for its stretch, which `signal` gives up when the view no longer needs it. */
export async function spectrogramTile(
	dataset: string,
	docId: string,
	level: number,
	tile: number,
	signal?: AbortSignal,
): Promise<ApiResult<SpectrogramTile>> {
	const url = serviceUrl(
		'viewer',
		`/api/datasets/${enc(dataset)}/documents/spectrogram/${level}/${tile}?key=${enc(docId)}`,
	);
	const answer = await readBytes(url, 'the viewer', { timeoutMs: PEAKS_WAIT_MS, signal });
	if (!answer.ok) return answer;
	const made = answerEntry('spectrogram tile', url, answer.data).derive('tile', ({ rows }) =>
		tileOf(rows),
	);
	return made
		? { ok: true, data: made }
		: {
				ok: false,
				status: 502,
				detail: 'the viewer answered a spectrogram tile without its cells',
			};
}

/** `docId`'s parts in `dataset`, in order, as the answer's columns: found, then fetched as chunks
 *  (`@workbench/explorer-api`'s `getDocChunks`), read through the dataset's view for their times and text. */
export const documentParts = stored(
	v.object({ dataset: v.string(), docId: v.string() }),
	async ({ dataset, docId }): Promise<ApiResult<Rows>> => {
		try {
			return { ok: true, data: (await getDocChunks(docId, undefined, dataset)).rows };
		} catch (e) {
			return e instanceof ApiError
				? { ok: false, status: e.status, detail: e.detail }
				: { ok: false, status: 0, detail: `the viewer is unreachable (${String(e)})` };
		}
	},
);

/** `docId`'s speaker turns in `dataset`, as columns; none where it declares no diarization. */
export const documentTurns = stored(
	v.object({ dataset: v.string(), docId: v.string() }),
	async ({ dataset, docId }): Promise<ApiResult<DiarTurns>> => {
		const url = serviceUrl('viewer', `/api/diarization?key=${enc(docId)}&dataset=${enc(dataset)}`);
		const answer = await readBytes(url, 'the viewer');
		if (!answer.ok) return answer;
		const entry = answerEntry('diarization', url, answer.data);
		return { ok: true, data: entry.derive('turns', ({ rows }) => turnsOf(rows)) };
	},
);
