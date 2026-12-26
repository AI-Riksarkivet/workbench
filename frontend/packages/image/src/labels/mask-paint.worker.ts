/// <reference lib="webworker" />
import { type PaintAnswer, type PaintJob, paintRects } from './mask-paint.ts';

/** The mask painter's worker (`MaskPainter`): a batch's run lengths in, its rectangles' texels out, moved to the asking
 *  thread. */
self.onmessage = ({ data }: MessageEvent<{ id: number; job: PaintJob }>) => {
	const answer: PaintAnswer = { id: data.id, pixels: paintRects(data.job) };
	(self as unknown as DedicatedWorkerGlobalScope).postMessage(
		answer,
		answer.pixels.map((pixels) => pixels.buffer),
	);
};
