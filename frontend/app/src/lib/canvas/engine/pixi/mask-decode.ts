import { decodeCounts, maskPicture } from '../mask-rle.js';

/** A mask's run lengths (COCO's compressed counts, as bytes) and the size it states, sent to be decoded. */
export interface MaskJob {
	counts: Uint8Array<ArrayBuffer>;
	height: number;
	width: number;
}

/** A mask as a bitmap pixi's WebGPU renderer uploads as it is (`copyExternalImageToTexture`; an `<img>` it would draw
 *  into a 2D canvas first, and warn that it did): its run lengths painted into the picture's pixels in one pass over the
 *  pixels it covers, with no picture format between. Null when the counts are not a mask of the size stated. */
export async function maskBitmap({ counts, height, width }: MaskJob): Promise<ImageBitmap | null> {
	const runs = decodeCounts(counts);
	const pixels = runs === null ? null : maskPicture(runs, height, width);
	if (pixels === null) return null;
	try {
		return await createImageBitmap(new ImageData(pixels, width, height));
	} catch {
		return null;
	}
}

/** What the decoding worker answers: the job's number and its bitmap, or null. */
export interface MaskAnswer {
	id: number;
	bitmap: ImageBitmap | null;
}

/**
 * Decodes masks off the render thread: a module worker (`mask-decode.worker.ts`) takes each job's bytes and hands back
 * its bitmap, moved rather than copied. A mask of 8192 x 8192 pixels is 145 to 185 ms of decoding (bun, measured
 * 2026-12-10), past a frame's budget (`docs/design/renderer.md` § 6.2) many times over, so none is decoded on
 * the thread that draws. Where no worker can be made (a test's runtime) a job is decoded where it was asked.
 */
export class MaskDecoder {
	private worker: Worker | null = null;
	private next = 0;
	private readonly waiting = new Map<number, (bitmap: ImageBitmap | null) => void>();

	/** The job's bitmap, or null when its counts are not a mask of the size stated, or the decoder was closed. */
	decode(job: MaskJob): Promise<ImageBitmap | null> {
		const worker = this.started();
		if (worker === null) return maskBitmap(job);
		const id = this.next++;
		return new Promise((resolve) => {
			this.waiting.set(id, resolve);
			worker.postMessage({ id, job }, [job.counts.buffer]);
		});
	}

	/** Stop the worker; a job still waiting answers null. */
	close(): void {
		this.worker?.terminate();
		this.worker = null;
		for (const resolve of this.waiting.values()) resolve(null);
		this.waiting.clear();
	}

	private started(): Worker | null {
		if (this.worker !== null) return this.worker;
		if (typeof Worker === 'undefined') return null;
		const worker = new Worker(new URL('./mask-decode.worker.ts', import.meta.url), {
			type: 'module',
		});
		worker.onmessage = ({ data }: MessageEvent<MaskAnswer>) => {
			const resolve = this.waiting.get(data.id);
			this.waiting.delete(data.id);
			if (resolve) resolve(data.bitmap);
			else data.bitmap?.close();
		};
		worker.onerror = () => {
			// A worker that cannot run answers nothing more: what waits is told null, and the next job starts another.
			this.close();
		};
		this.worker = worker;
		return worker;
	}
}
