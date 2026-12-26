/**
 * What the `<audio>` element that is a film's sound and clock tells about its timeline (`docs/design/renderer.md` §4.4).
 *
 * - **The sound's output latency** (`outputLatency`): the element reports the sound it has handed on, heard this much
 *   later. Read from an `AudioContext` on the same output, made once, on a person's gesture (a context made without one
 *   is refused by the browser's autoplay rule, and says so on the console). Measured in the suite's headless Chromium
 *   159: `outputLatency` 0 (no device), `baseLatency` 10.7 ms.
 * - **One timeline.** The element and the frames count time from the same zero: the container's, with its edit list
 *   applied by each reader (Chromium's FFmpeg demuxer, mediabunny's), bucket 0 at 0 on the media's clock as `derive`
 *   counts it. Where mediabunny applies an edit list only in part it says so and the file is not decoded here
 *   (`film.ts`); every other file the suite's films hold to FFmpeg's times (`film.spec.ts`: the frame drawn while
 *   playing is the one whose interval holds the element's time, on films with B-frames, a trimmed start, a leading
 *   empty edit and uneven frame times). No offset is measured off the element at run time: its buffered ranges start
 *   wherever it was sought, and Chromium may report 0 for a range that does not begin there.
 */

let context: AudioContext | null = null;

/** The output latency of the sound, in seconds: 0 until a gesture lets a context be made. */
export function outputLatency(): number {
	if (context === null) {
		if (typeof AudioContext === 'undefined' || !navigator.userActivation?.isActive) return 0;
		context = new AudioContext();
	}
	return Number.isFinite(context.outputLatency) ? context.outputLatency : 0;
}
