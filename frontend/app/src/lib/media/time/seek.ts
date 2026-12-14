/**
 * A seek past the length a media element states. Chromium clamps a seek to the length it has read so far, and reads
 * more of a stream that starts late only as the playhead gets there: measured in Chromium 159 on an MP4 whose sound
 * starts 2 s in and lasts 3 s, a seek to 4.5 s lands at the 3.03 s it states and the element then states 4.07 s; a seek
 * from there lands at 4.07 s and it states 4.88 s. The length grows as the element reads on, before or after the seek
 * has landed, and on a loaded machine in many small steps for what one seek read (3.029 s, 3.045 s, 3.088 s and so on
 * to 3.301 s within 5 ms, measured in the browser suite at a one-minute load of 22 on 20 cores). The time line spans the
 * recording's whole length (`mediaLength`), so a seek it asks for is made again from where the element's end cut it,
 * once that seek has landed and the end has grown: each seek made again reads a stretch further, however many steps the
 * element states it in.
 */

/** Seeks made again at the most: each, made once the one before landed, reads a stretch further, and a few cover the
 *  seconds a late start leaves out. */
const SEEK_TRIES = 8;
/** Within this, two times are one: Chromium cuts a seek at exactly the length it states. */
const SAME = 1e-3;

/** What of a media element a seek reads and sets: an `HTMLMediaElement`, or a stand-in for one. */
export interface SeekableMedia {
	currentTime: number;
	readonly duration: number;
	/** Whether a seek is on its way: still true at an earlier seek's `seeked` while this one has not landed. */
	readonly seeking: boolean;
	addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void;
	removeEventListener(type: string, listener: () => void): void;
}

/**
 * Sets `media`'s playhead to `t`, and where the element cuts the seek short at the length it states, seeks again once
 * that seek has landed (its `seeked`, after its own `seeking`) and the element states more, which it says by
 * `durationchange`, before or after the landing (above). The cut is read from the playhead at once, as the seek is
 * made, never from the seek's events: a seek asked while another is still landing gets that other's `seeked` first,
 * then its own `seeking` (measured in the browser suite's Chromium under load), so only a `seeked` after this seek's
 * own `seeking`, with the element no longer seeking, is its landing. The playhead stays where the cut put it until then; a playhead moved meanwhile (another
 * seek, playback) gives this one up.
 */
export function seekThrough(media: SeekableMedia, t: number, tries = SEEK_TRIES): void {
	media.currentTime = t;
	const cut = media.currentTime;
	if (tries <= 0 || !(t > cut + SAME)) return;
	let started = false;
	let landed = false;
	const done = (): void => {
		media.removeEventListener('durationchange', look);
		media.removeEventListener('seeking', start);
		media.removeEventListener('seeked', land);
	};
	function look(): void {
		if (Math.abs(media.currentTime - cut) > SAME) return done();
		if (!landed || !(media.duration > cut + SAME)) return;
		done();
		seekThrough(media, t, tries - 1);
	}
	function start(): void {
		started = true;
	}
	function land(): void {
		// An earlier seek's `seeking` and `seeked`, queued before this seek listened, may come first: its `seeked` finds
		// the element still seeking, for this seek, and is not this seek's landing.
		if (!started || media.seeking) return;
		landed = true;
		look();
	}
	media.addEventListener('durationchange', look);
	media.addEventListener('seeking', start);
	media.addEventListener('seeked', land);
}
