/// <reference lib="webworker" />
import type { PictureAnswer, PictureJob } from './picture-decode.js';

/** The picture decoder's worker (`PictureDecoder`): a still's bytes in, its bitmap out, moved to the asking thread. */
self.onmessage = async ({ data }: MessageEvent<{ id: number; job: PictureJob }>) => {
	let answer: PictureAnswer;
	try {
		answer = {
			id: data.id,
			bitmap: await createImageBitmap(data.job.bytes, data.job.options),
			error: null,
		};
	} catch (error) {
		answer = { id: data.id, bitmap: null, error: String(error) };
	}
	(self as unknown as DedicatedWorkerGlobalScope).postMessage(
		answer,
		answer.bitmap ? [answer.bitmap] : [],
	);
};
