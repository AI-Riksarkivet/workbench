/**
 * The playing video's clock (`docs/design/renderer.md` §4.3): the hidden `<audio>` element's `currentTime`, smoothed,
 * and moved back by what the sound takes to be heard. Pure: the element's readings and the time they were read at come
 * in, a moment on the media's timeline comes out.
 *
 * - **Smoothed.** The element's `currentTime` moves in steps (Chromium advances it as it hands sound to the output, not
 *   every animation frame). Taken as it comes, a step of more than a frame passes a frame between two animation frames:
 *   anchored on each change, the suite's Chromium 159 skipped 7 of a 30 fps film's 90 frames in 3 s at 1×, every one of
 *   them decoded in time. So the clock runs at the wall clock times the rate, and is drawn toward the element's word
 *   (its last reading run on since it was seen) by a share of the difference that grows with the time passed
 *   (`PULL_SECONDS` to close most of it): it never jumps, and never steps backwards while playing.
 * - **The sound's start.** After playing starts, the element's reading stands still until its sound is under way (tens
 *   of ms in Chromium, then a jump): the clock stands at where playing began until the reading first moves, and runs
 *   from that reading, so the picture does not run ahead of a sound not yet heard.
 * - **A seek.** The element's word further than `HOLD` from the clock is a seek, or a stall the sound has caught up
 *   from: the clock goes there at once.
 * - **The picture's lead.** The element reports the sound it has handed on, which is heard `latency` seconds later (the
 *   output's latency, `AudioContext.outputLatency`); the frame shown is the one at the clock less that much of the
 *   film (the latency times the rate), so picture and sound meet. Never less than where playing began (or a seek landed): playing from frame `n` shows `n` first.
 */

/** The element's word this far from the clock, in seconds, is a seek, not its unevenness. */
const HOLD = 0.25;
/** The time, in seconds, over which the clock closes about two thirds of its difference from the element's word. */
const PULL_SECONDS = 0.25;
/** For `STARTING` seconds after playing starts, a clock ahead of the element's word closes it over `PULL_AHEAD_SECONDS`
 *  instead (slowing, never stepping back): the element's sound is slow to start (measured in the suite's Chromium at 1×,
 *  its time moved 7 ms at the press, stood still, moved 12 ms, then stood still for 50 ms), and a clock run on through
 *  that showed frames before their sound. Only then: later, the element's readings are late by up to a step, and a pull
 *  quicker one way than the other would hold the clock behind it (measured: up to two frames behind at 2×). */
const STARTING = 0.5;
/** The clock runs at the speed the element's time moved over the last `SPEED_SECONDS` of its readings (at least half of
 *  that span read), within `SPEED_SPAN` of its rate either way, else at its rate. A clock run at the rate while the
 *  element's time moves slower (measured in the suite's Chromium at 2× on a loaded host: 1.98 s a second and less) stays
 *  ahead of it by the difference times `PULL_SECONDS`, up to a frame. */
const SPEED_SECONDS = 1;
const SPEED_SPAN = 0.1;
const PULL_AHEAD_SECONDS = 0.05;

export class SmoothedClock {
	/** The element's reading at its last change, and the wall time (ms) it was seen at. */
	#reading = 0;
	#seenAt = 0;
	/** The clock's last answer, before the latency is taken off, and the wall time (ms) it was given at. */
	#answered = 0;
	#answeredAt = 0;
	/** Where playing began, or the last seek while playing landed: the latency is never taken off below it. */
	#start = 0;
	/** The wall time (ms) playing started at. */
	#startedAt = 0;
	#playing = false;
	/** The last moment `advance` answered while playing, the latency taken off: what the picture was told to show. */
	#moment: number | null = null;
	/** The element's readings at their changes since playing started, the last `SPEED_SECONDS`: [wall ms, seconds]. */
	#changes: [number, number][] = [];
	/** Whether the element's reading has moved since playing started. */
	#moving = false;
	#rate = 1;

	/** The element's reading, `seconds`, seen at wall time `now` (ms), playing at `rate` or paused. */
	observe(seconds: number, now: number, rate: number, playing: boolean): void {
		const was = this.#playing;
		this.#playing = playing;
		this.#rate = rate;
		if (!playing || !was) {
			this.#reading = seconds;
			this.#seenAt = now;
			this.#answered = seconds;
			this.#answeredAt = now;
			this.#start = seconds;
			this.#startedAt = now;
			this.#moving = false;
			this.#changes = [];
			return;
		}
		if (seconds === this.#reading) return;
		this.#reading = seconds;
		this.#seenAt = now;
		this.#changes.push([now, seconds]);
		while ((this.#changes[0]?.[0] ?? now) < now - SPEED_SECONDS * 1000) this.#changes.shift();
		if (!this.#moving) {
			this.#moving = true;
			this.#answered = seconds;
			this.#answeredAt = now;
		}
	}

	/** The moment the frame drawn last is at (`advance`), for every other reader in the frame (the strip's playhead): a
	 *  read, which moves nothing. Null while stopped and before a play's first frame. */
	get moment(): number | null {
		return this.#moment;
	}

	/** Playing stopped: the next reading while playing starts the clock again from that reading, wherever the element was
	 *  put meanwhile (a step back while paused included), never from where it stood before; and no moment is named until
	 *  the next play's first frame. */
	stop(): void {
		this.#playing = false;
		this.#moment = null;
	}

	/** The speed the element's time moves at, film seconds a wall second (`SPEED_SECONDS`). */
	#speed(): number {
		const first = this.#changes[0];
		const last = this.#changes.at(-1);
		if (!first || !last || last[0] - first[0] < (SPEED_SECONDS * 1000) / 2) return this.#rate;
		const measured = ((last[1] - first[1]) * 1000) / (last[0] - first[0]);
		return Math.abs(measured / this.#rate - 1) <= SPEED_SPAN ? measured : this.#rate;
	}

	/** The moment on the media's timeline at animation frame `now` (ms), the sound's output latency `latency` (s) taken
	 *  off while playing: the clock moved on to it, once a frame, by the one who draws that frame. Never less than the
	 *  last answer while playing, short of a seek. Paused, the element's reading, and nothing moves. */
	advance(now: number, latency = 0): number {
		const speed = this.#speed();
		const word = this.#reading + (this.#playing ? ((now - this.#seenAt) / 1000) * speed : 0);
		if (!this.#playing) return word;
		if (!this.#moving) {
			this.#moment = this.#start;
			return this.#start;
		}
		const elapsed = Math.max(0, now - this.#answeredAt) / 1000;
		const run = this.#answered + elapsed * speed;
		let t: number;
		if (Math.abs(word - run) > HOLD) {
			t = word;
			this.#start = word;
		} else {
			const starting = word < run && now - this.#startedAt < STARTING * 1000;
			const pull = 1 - Math.exp(-elapsed / (starting ? PULL_AHEAD_SECONDS : PULL_SECONDS));
			t = Math.max(this.#answered, run + (word - run) * pull);
		}
		this.#answered = t;
		this.#answeredAt = now;
		// The latency is wall time; the film moves through `rate` seconds of it each second.
		this.#moment = Math.max(this.#start, t - latency * this.#rate);
		return this.#moment;
	}
}
