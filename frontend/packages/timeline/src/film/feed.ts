/**
 * What the decoder does to show a wanted frame (`docs/design/renderer.md` §4.3, "Feeding"). Pure: the decoder's state
 * in, one decision out.
 *
 * - A frame already in the ring is shown from it: nothing is decoded.
 * - A frame the decoder has been fed, or will reach by going on in the group it is in or the next one, is reached by
 *   **going on**: the feed runs on past it until it comes out, however many more frames the decoder holds back, and
 *   crosses into the next group when the one it is in runs out. The decoder is never emptied (`flush`) to get it.
 * - Anything else (a frame behind what came out, a frame further on than the next group, a decoder that is closed or
 *   was emptied at the file's end) is a **restart** at the wanted frame's keyframe. A decoder restarted and not fed yet
 *   goes on from the keyframe it was restarted at: the feed may wait before its first chunk, and asking again then is
 *   not another restart.
 * - **Playing**, a frame in the next group is a restart at its keyframe too: the clock does not wait while the rest of
 *   the group being fed is decoded, so a decoder slower than the film skips to the clock's group instead of falling
 *   further behind it.
 */
import { before, type Frame } from './frames.ts';

/** The decoder as the decision reads it. */
export interface DecoderState {
	/** Whether it is configured and was not emptied since: false for a new, closed, failed or flushed decoder. */
	readonly ready: boolean;
	/** The `seq` it was last restarted at, and the last `seq` fed since; null when nothing has been fed. */
	readonly from: number | null;
	readonly fed: number | null;
	/** The last frame that came out, in presentation order; null when none has since the restart. */
	readonly out: Frame | null;
	/** The keyframe `seq` of the group after the one holding the last frame fed; null at the file's last group or when
	 *  that is not known. */
	readonly nextKey: number | null;
	/** The keyframe `seq` the last restart was asked for, where it started earlier (the browser cannot start at an open
	 *  group's keyframe, nor a leading frame's): the feed is on its way there. Null when it started where asked. */
	readonly toward: number | null;
}

export type FeedPlan =
	| { readonly kind: 'ring' }
	| { readonly kind: 'go-on' }
	| { readonly kind: 'restart'; readonly at: number };

/**
 * How to show `wanted`, whose group's keyframe is `key`, on a decoder in `state`; `inRing` says whether the ring holds it,
 * and `playing` whether a clock is moving on meanwhile.
 */
export function plan(
	wanted: Frame,
	key: number,
	state: DecoderState,
	inRing: boolean,
	playing = false,
): FeedPlan {
	if (inRing) return { kind: 'ring' };
	const restart = { kind: 'restart', at: key } as const;
	if (!state.ready || state.from === null) return restart;
	// Fed before this restart's start: the decoder never saw it.
	if (key < state.from) return restart;
	// Already out (and since let go of, or it would be in the ring): it will not come out again.
	if (state.out !== null && !before(state.out, wanted)) return restart;
	// On the way to where the last restart was asked to reach: going on gets there.
	if (state.toward !== null && key <= state.toward) return { kind: 'go-on' };
	// Restarted and not fed yet (the feed waits between a restart and its first chunk, for the decoder's queue or the
	// next animation frame): the feed starts at the restart's keyframe.
	const reached = state.fed ?? state.from;
	// Fed, or in the group being fed: it comes out as the feed goes on.
	if (wanted.seq <= reached || key <= reached) return { kind: 'go-on' };
	// In the group right after the one being fed: going on reaches it with no restart.
	if (!playing && state.nextKey !== null && key === state.nextKey) return { kind: 'go-on' };
	return restart;
}

/** The most chunks waiting in the decoder before the feed waits for it (`decodeQueueSize`): this design's bound. */
const QUEUE_BOUND = 4;

/** Whether the feed may hand the decoder another chunk now. */
export const mayFeed = (queued: number): boolean => queued <= QUEUE_BOUND - 1;

/**
 * What the decoder may be fed in one animation frame before the feed waits for the next (`paced`, which `decoder.ts`
 * runs), one frame at the least whatever its size: each frame counts the bytes the ring keeps it in (`slotBytes`, four a
 * pixel) and 1 MiB more (`frameCost`).
 * A frame's cost is paid in the GPU process's main thread for every frame that comes out, kept or not: Chromium uploads a
 * decoded frame's planes to a shared image made for it as it hands it out (`WritePixelsYUV`), and its copy into the ring
 * converts it to RGBA. Traced in Chromium 159 on the NVIDIA host, one jump each: 5.5 ms a frame of a 1920 × 1080 film
 * (737 ms for 135), 1.6 ms of a 720 × 576 one (591 ms for 362), so about 0.6 ms a frame whatever its size, the cost of
 * about 1 MiB, and 2.35 ms a megapixel. 20 MiB asks about 12 ms of it an animation frame: two 1080p frames, seven of the
 * 720 × 576 film, one 4K frame. Bounding the frames copied instead (4 an animation frame, 8 with those already fed)
 * asked 50 ms at 1080p, and every animation frame stretched to about 76 ms with the canvas's frames waiting behind it for
 * up to a second; bounding bytes alone gave the small film fourteen frames, over 20 ms.
 */
export const FEED_BYTES_PER_FRAME = 20 * 2 ** 20;

/** What one frame counts against `FEED_BYTES_PER_FRAME`: `ringBytes`, the bytes the ring keeps it in, and 1 MiB. */
export const frameCost = (ringBytes: number): number => ringBytes + 2 ** 20;

/** Whether an animation frame in which `fed` bytes of frames were fed has room for another frame costing `cost`
 *  (`frameCost`): the first is always fed, whatever its size. */
export const paced = (fed: number, cost: number): boolean =>
	fed === 0 || fed + cost <= FEED_BYTES_PER_FRAME;
