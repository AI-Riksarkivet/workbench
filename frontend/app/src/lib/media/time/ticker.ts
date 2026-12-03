/**
 * What paces a time strip's playhead while a recording plays (`TimeStrip.svelte`'s `ticker`). A video's strip is paced by
 * the frames the element presents, so it is drawn no more often than the picture above it; a recording with no picture is
 * paced by the strip's own animation frames.
 */

/** Each frame `video` presents, through `requestVideoFrameCallback`, until the returned function is called. */
export function presentedFrames(video: HTMLVideoElement): (tick: () => void) => () => void {
	return (tick) => {
		let alive = true;
		let handle = 0;
		const each = (): void => {
			if (!alive) return;
			tick();
			handle = video.requestVideoFrameCallback(each);
		};
		handle = video.requestVideoFrameCallback(each);
		return () => {
			alive = false;
			video.cancelVideoFrameCallback(handle);
		};
	};
}
