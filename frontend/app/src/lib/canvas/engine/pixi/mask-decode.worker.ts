/// <reference lib="webworker" />
import { type MaskAnswer, type MaskJob, maskBitmap } from './mask-decode.js';

/** The mask decoder's worker (`MaskDecoder`): a job's run lengths in, its bitmap out, moved to the asking thread. */
self.onmessage = async ({ data }: MessageEvent<{ id: number; job: MaskJob }>) => {
	const bitmap = await maskBitmap(data.job);
	const answer: MaskAnswer = { id: data.id, bitmap };
	(self as unknown as DedicatedWorkerGlobalScope).postMessage(answer, bitmap ? [bitmap] : []);
};
