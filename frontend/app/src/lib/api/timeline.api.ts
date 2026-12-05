/**
 * A document's time as the viewer answers it, for a canvas over its recording or video: its waveform
 * (`GET /api/datasets/{id}/documents/{doc}/peaks`, `viewer.services.peaks`), built into its zoom levels here, its parts
 * (`/api/doc-chunks`) and its speaker turns (`/api/diarization`). Each names its dataset itself rather than the
 * explorer's active one, so a canvas reads the task's own dataset whatever page was open before. Read as the person.
 */
import * as v from 'valibot';
import { readRows, turnsOf, type DiarTurns, type Rows } from '@workbench/explorer-api';
import { peaksOf, waveformOf, type Waveform } from '#lib/media/time/waveform/peaks.ts';
import { query } from '#lib/reads.svelte.ts';
import { readBytes, type ApiResult } from './client.ts';
import { serviceUrl } from './services.ts';

const enc = encodeURIComponent;

/** How long a waveform is waited for: the viewer decodes a cold one within its own deadline (`viewer.services.peaks`
 *  `DEADLINE_SECONDS`, 120 s; a five-hour film's took 18 s, measured 2026-11-29), past a plain read's 8 s. */
const PEAKS_WAIT_MS = 125_000;

/** The waveform of `docId`'s sound in `dataset`, or the viewer's reason there is none. */
export const documentPeaks = query(
	v.object({ dataset: v.string(), docId: v.string() }),
	async ({ dataset, docId }): Promise<ApiResult<Waveform>> => {
		const answer = await readBytes(
			serviceUrl('viewer', `/api/datasets/${enc(dataset)}/documents/${enc(docId)}/peaks`),
			'the viewer',
			{ timeoutMs: PEAKS_WAIT_MS },
		);
		if (!answer.ok) return answer;
		const peaks = peaksOf(readRows(answer.data.bytes));
		return peaks
			? { ok: true, data: waveformOf(peaks) }
			: { ok: false, status: 502, detail: 'the viewer answered a waveform without its levels' };
	},
);

/** `docId`'s parts in `dataset`, in order, as the answer's columns: read through the dataset's view for their times
 *  and text. */
export const documentParts = query(
	v.object({ dataset: v.string(), docId: v.string() }),
	async ({ dataset, docId }): Promise<ApiResult<Rows>> => {
		const answer = await readBytes(
			serviceUrl('viewer', `/api/doc-chunks/${enc(docId)}?dataset=${enc(dataset)}`),
			'the viewer',
		);
		return answer.ok ? { ok: true, data: readRows(answer.data.bytes) } : answer;
	},
);

/** `docId`'s speaker turns in `dataset`, as columns; none where it declares no diarization. */
export const documentTurns = query(
	v.object({ dataset: v.string(), docId: v.string() }),
	async ({ dataset, docId }): Promise<ApiResult<DiarTurns>> => {
		const answer = await readBytes(
			serviceUrl('viewer', `/api/diarization/${enc(docId)}?dataset=${enc(dataset)}`),
			'the viewer',
		);
		return answer.ok ? { ok: true, data: turnsOf(readRows(answer.data.bytes)) } : answer;
	},
);
