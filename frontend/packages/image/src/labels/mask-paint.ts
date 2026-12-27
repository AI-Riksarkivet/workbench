// Built into this code rather than a file of its own, which could fail to come when the first one is needed.
import PaintWorker from './mask-paint.worker.ts?worker&inline';
import { decodeCounts, paintMask } from './mask-rle.ts';

/** One mask of a rectangle: where it lies in it, the size it states, the scale it is drawn at, and its run lengths
 *  (COCO's compressed counts) as `counts[from..to]` of the job. */
export interface PaintedMask {
	x: number;
	y: number;
	height: number;
	width: number;
	scale: number;
	from: number;
	to: number;
}

/** A rectangle of a page to paint: its size in texels and the masks in it. */
export interface PaintedRect {
	width: number;
	height: number;
	masks: PaintedMask[];
}

/** A batch of masks to paint: its rectangles, and every mask's run lengths one after the other. */
export interface PaintJob {
	rects: PaintedRect[];
	counts: Uint8Array<ArrayBuffer>;
}

/** Each rectangle's texels, one byte each, row-major: 255 where a mask covers it. A mask whose counts are not a mask of
 *  the size it states leaves its texels clear. */
export function paintRects({ rects, counts }: PaintJob): Uint8Array<ArrayBuffer>[] {
	return rects.map(({ width, height, masks }) => {
		const pixels = new Uint8Array(width * height);
		for (const mask of masks) {
			const runs = decodeCounts(counts, mask.from, mask.to);
			if (runs === null) continue;
			const at = mask.y * width + mask.x;
			paintMask(runs, mask.height, mask.width, {
				pixels,
				stride: width,
				at,
				scale: mask.scale,
				value: 255,
			});
		}
		return pixels;
	});
}

/** What the worker answers: the job's number and its rectangles' texels. */
export interface PaintAnswer {
	id: number;
	pixels: Uint8Array<ArrayBuffer>[];
}

/**
 * Paints masks off the thread that draws: a worker (`mask-paint.worker.ts`) takes a batch's run lengths and
 * hands back the texels of each of its rectangles, moved rather than copied. One mask of 8192 × 8192 pixels is 145 to
 * 185 ms of decoding (bun, measured 2026-12-10), past a frame's budget (`docs/design/renderer.md` §6.2) many times
 * over. Jobs are answered in the order sent.
 */
export class MaskPainter {
	#worker: Worker | null = null;
	#next = 0;
	readonly #waiting = new Map<
		number,
		{ answer: (pixels: Uint8Array<ArrayBuffer>[]) => void; fail: (error: Error) => void }
	>();

	/** The texels of the job's rectangles. Rejects when the worker stops or the painter is closed. */
	paint(job: PaintJob): Promise<Uint8Array<ArrayBuffer>[]> {
		const worker = this.#started();
		const id = this.#next++;
		return new Promise((answer, fail) => {
			this.#waiting.set(id, { answer, fail });
			worker.postMessage({ id, job }, [job.counts.buffer]);
		});
	}

	/** Start the worker now: a worker's start waits for its page's main thread, so one started when the first masks are
	 *  sent sits behind the item's whole opening (measured on the 5,000-shape item: its first message ran 399 ms after
	 *  the label table's bytes arrived). */
	start(): void {
		this.#started();
	}

	/** Stop the worker; every job waiting is rejected. */
	close(): void {
		this.#worker?.terminate();
		this.#worker = null;
		this.#failAll('the mask painter was closed');
	}

	#failAll(reason: string): void {
		for (const { fail } of this.#waiting.values()) fail(new Error(reason));
		this.#waiting.clear();
	}

	#started(): Worker {
		if (this.#worker !== null) return this.#worker;
		const worker = new PaintWorker();
		worker.onmessage = ({ data }: MessageEvent<PaintAnswer>) => {
			const waiting = this.#waiting.get(data.id);
			this.#waiting.delete(data.id);
			waiting?.answer(data.pixels);
		};
		worker.onerror = (event) => {
			// A worker that cannot run answers nothing more: what waits is refused, and the next job starts another.
			event.preventDefault();
			worker.terminate();
			if (this.#worker === worker) this.#worker = null;
			this.#failAll(`the mask painter stopped: ${event.message || 'no reason given'}`);
		};
		this.#worker = worker;
		return worker;
	}
}
