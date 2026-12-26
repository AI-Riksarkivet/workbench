/**
 * How a time line plays media and moves its playhead: ONE interface (`VideoTransport`) over the two ways a video's frames
 * reach the stage that draws them.
 *
 * - **The element's** (`ElementTransport`, `./element-transport.svelte.ts`): a `<video>` element presents its frames and
 *   the stage copies each one; and a recording's `<audio>`, which has no frame. Every time is the element's clock.
 * - **Decoded** (`DecodedTransport`, `../film/decoded-transport.svelte.ts`): the frames are decoded here, and the element
 *   is the sound and the clock.
 *
 * Either way, a press on the frame that begins a shape, or takes a handle of one, while it plays stops it on the frame
 * the press was made on (`holdFrame`): the shape is saved on the frame it was drawn over, not on one playback reached
 * before the pointer was let go.
 */
import type { FrameMeter } from '@workbench/gpu/frame';
import { lastUnit, unitAt, type TimeBase } from '../time-base.ts';

/** What a transport asks of what holds it (`Playback`, `./playback.svelte.ts`). */
export interface TransportHost {
	/** The media element bound now: the decoded path's `<audio>`, else the `<video>` or the recording's `<audio>`. */
	element(): HTMLMediaElement | null;
	/** The item's time base, which the playhead is counted in. */
	base(): TimeBase;
	/** The unit the playhead is on. */
	cursor(): number;
	/** Move the playhead, which the shapes are drawn at, to `unit`. */
	setCursor(unit: number): void;
	/** `seconds` within the recording, as far as its length is known. */
	clamp(seconds: number): number;
	/** Whether the item's dataset declares its time base: on the element's path a step has no frame to go to without it. */
	declared(): boolean;
	/** A source being renewed is paused by the browser: it must not play on once it is back. */
	stayPaused(): void;
	/** The person put the playhead at `seconds`, by a jump or a step, or is where playing left it (`stopped`): the time line
	 *  shows it there. Where an item opens is the holder's own word (`VideoTransport.open`) and is not told back. */
	placed(seconds: number, stopped?: boolean): void;
}

/** The stage a video's frames are drawn on (`@workbench/image`'s, which this names no more of than it calls), with the
 *  readout's meter. `commit` runs in the render that draws the frame, so what is drawn over it moves with it. */
export interface TransportStage {
	image: {
		showFrame(commit?: () => void): void;
		showVideoFrame(commit?: () => void): void;
	};
	meter: FrameMeter | null;
}

export interface VideoTransport {
	/** Where the playhead is drawn while playing, in seconds, read once an animation frame by the strip: the moment the
	 *  frame drawn is at. */
	moment(): number;
	/** The unit `[` and `]` mark at, the element's clock at `seconds`: the frame being reached or shown, else the unit
	 *  the clock is in. */
	markUnit(seconds: number): number;
	/** Go to `seconds`, within the recording. */
	seek(seconds: number): void;
	/** Go `seconds` on from where the playhead is, or is on its way to (back, where negative), so that quick presses of a
	 *  key add up. */
	skip(seconds: number): void;
	/** Go to unit `unit` of the item's base. */
	seekUnit(unit: number): void;
	/** Step `n` frames from the one the playhead is on. */
	step(n: number): void;
	/** Play from where the playhead is, or is on its way to. */
	play(): void;
	/** A gesture on the frame begins: playing stops on the frame shown. */
	holdFrame(): void;
	/** The element has read its media: the playhead opens at `seconds` (where the tab left it, or its part's start). */
	open(seconds: number): void;
	/** The element was paused or played: what is undone when it changes again. */
	paused(paused: boolean): (() => void) | undefined;
	/** The element's clock was sent somewhere, whoever sent it (its `seeking`). */
	seeking(): void;
	/** A seek of the element landed: for frames that are the element's own. */
	seeked?(): void;
	/** Draw on `stage` from now; what is returned lets it go. */
	attach(stage: TransportStage): () => void;
	/** The shapes over the stage are loaded: the frame shown is drawn and the playhead put on it. */
	shapesLoaded(stage: TransportStage): void;
}

/** `el` played, as a key or a button asked. A play that a pause then interrupts (the person's own, a held frame, or the
 *  browser's when the source fails) is rejected with an `AbortError` that is nobody's to hear, and one of a source that
 *  cannot be played with a `NotSupportedError`, which the element's own `error` has said; any other refusal is the
 *  browser's and is left to surface. */
export function start(el: HTMLMediaElement): void {
	el.play().catch((err: unknown) => {
		if (!(err instanceof DOMException && /^(Abort|NotSupported)Error$/.test(err.name))) throw err;
	});
}

/** What a film's frames are taken to last where nothing says: the longest that is usual, so its last is never missed. */
const USUAL_FRAME: TimeBase = { num: 1, den: 24 };

/** Played on its last frame, a film starts over, as an element does by itself once it has ended: its clock stands inside
 *  that frame, which would be over at once. `base` is one frame of it. */
export function startOver(
	el: Pick<HTMLMediaElement, 'currentTime' | 'duration'>,
	base: TimeBase = USUAL_FRAME,
): void {
	if (unitAt(el.currentTime, base) >= lastUnit(el.duration, base)) el.currentTime = 0;
}
