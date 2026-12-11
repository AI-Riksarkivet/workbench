import { describe, expect, it } from 'vitest';
import { mayFeed, plan, type DecoderState } from './feed.ts';
import type { Frame } from './frames.ts';

const frame = (seq: number, pts = seq * 512): Frame => ({ seq, pts, duration: 512, key: false });

/** A decoder restarted at group 60, fed to 70, frame 65 out last, the next group keyed 120. */
const warm: DecoderState = {
	ready: true,
	from: 60,
	fed: 70,
	out: frame(65),
	nextKey: 120,
	toward: null,
};

describe('plan', () => {
	it('shows a frame the ring holds without decoding', () => {
		expect(plan(frame(10), 0, warm, true)).toEqual({ kind: 'ring' });
	});

	it('goes on, never restarting, for a frame fed and not out yet, one in the group being fed, or one in the next', () => {
		expect(plan(frame(68), 60, warm, false)).toEqual({ kind: 'go-on' });
		expect(plan(frame(90), 60, warm, false)).toEqual({ kind: 'go-on' });
		expect(plan(frame(125), 120, warm, false)).toEqual({ kind: 'go-on' });
	});

	it('restarts at the frame’s keyframe for a frame already out, one before the restart, or one past the next group', () => {
		expect(plan(frame(64), 60, warm, false)).toEqual({ kind: 'restart', at: 60 });
		expect(plan(frame(10), 0, warm, false)).toEqual({ kind: 'restart', at: 0 });
		expect(plan(frame(200), 180, warm, false)).toEqual({ kind: 'restart', at: 180 });
	});

	it('playing, restarts at the frame’s keyframe for a frame in the next group rather than decode the rest of this one: the clock will not wait for it', () => {
		expect(plan(frame(125), 120, warm, false, true)).toEqual({ kind: 'restart', at: 120 });
		// In the group being fed, or fed already, it goes on as when paused.
		expect(plan(frame(90), 60, warm, false, true)).toEqual({ kind: 'go-on' });
		expect(plan(frame(68), 60, warm, false, true)).toEqual({ kind: 'go-on' });
	});

	it('goes on toward the keyframe a restart was asked for, from the earlier one the browser could start at', () => {
		// Asked for 180, started at 60 (an open group's keyframes are no place to start): fed to 70, it goes on.
		const started = { ...warm, toward: 180 };
		expect(plan(frame(185), 180, started, false)).toEqual({ kind: 'go-on' });
		expect(plan(frame(185), 180, started, false, true)).toEqual({ kind: 'go-on' });
		// A frame past it is a restart as before.
		expect(plan(frame(245), 240, started, false)).toEqual({ kind: 'restart', at: 240 });
	});

	it('restarts a decoder that is closed, emptied at the end, or never fed', () => {
		expect(plan(frame(68), 60, { ...warm, ready: false }, false)).toEqual({
			kind: 'restart',
			at: 60,
		});
		expect(plan(frame(68), 60, { ...warm, from: null, fed: null, out: null }, false)).toEqual({
			kind: 'restart',
			at: 60,
		});
	});
});

describe('mayFeed', () => {
	it('hands the decoder a chunk only while its queue holds fewer than four', () => {
		expect([0, 3, 4, 5].map(mayFeed)).toEqual([true, true, false, false]);
	});
});
