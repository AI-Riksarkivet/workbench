/**
 * The warm decoder (`docs/design/renderer.md` §4.3): one WebCodecs `VideoDecoder` that lives while the film is open, fed
 * from the file's own packets by the rules of `feed.ts`, each frame it gives handed on at once (`onFrame`, which copies
 * it into the ring and closes it) and matched to its sample by its timestamp, never by the order frames come out in.
 *
 * - It is fed until the wanted frame comes out, however many frames the decoder holds back, and on into the next group;
 *   never emptied (`flush`) for a step, only once at the file's end, after which it is reset before it is fed again.
 * - Nothing more is fed while its queue holds `QUEUE_BOUND` chunks: the feed waits for its `dequeue`.
 * - Nothing more is fed once `FEED_BYTES_PER_FRAME` of frames were fed in this animation frame (`feed.ts`'s `paced`):
 *   the feed waits for the next.
 * - A decoder closed from outside is made again and fed from the wanted frame's keyframe. One that fails (its `error`),
 *   a frame that does not come out of two restarts for it, or a read of the file that fails, is the film's failure
 *   (`onFail`): its holder says so and shows the film another way.
 * - **A restart starts where the browser can decode from.** A group's keyframe as the container marks it is not always
 *   one: x264's open groups mark an I-frame with a recovery point, which Chromium's decoder refuses to start at
 *   (measured in the suite's Chromium 159 on `open-gop.mp4`: an error and nothing out), so the restart is at the last
 *   keyframe at or before it that mediabunny finds in the bitstream (`verifyKeyPackets`); and a frame shown before its
 *   own group's keyframe (a leading B-frame of an open group) is predicted from the group before, so it is decoded from
 *   that group's keyframe.
 * - The table is read a group at a time, as the feed and the questions about frames reach it (`FrameIndex`).
 * - A frame goes to the decoder with its own time in the track's units as its timestamp, and is found again by it when
 *   it comes out: exact at any timescale, where whole microseconds would make two frames one past a million units a
 *   second.
 */
import type { EncodedPacket } from 'mediabunny';
import { frameIn } from '@ui-kit/core/element-size';
import { errorText, type Film } from './film.ts';
import { frameCost, mayFeed, paced, plan, type DecoderState } from './feed.ts';
import { before, FrameIndex, presented, unitsOf, type Frame, type Group } from './frames.ts';
import { slotBytes } from './ring.ts';

/** What a decoder tells whoever watches it, for the browser suite and the perf readings (`test-hooks.ts`): none in
 *  production. */
export interface DecoderProbe {
	/** A decoder was made (the first included). */
	made(): void;
	/** It was (re)started at a keyframe. */
	restarted(): void;
	/** It was emptied (`flush`): at the file's end only. */
	flushed(): void;
	/** A chunk was fed; `queued` is the decoder's queue after it. */
	fed(queued: number): void;
	/** A frame came out, before it is handed on. */
	output(image: VideoFrame): void;
	/** An animation frame began after one in which `bytes` of frames were fed (`FEED_BYTES_PER_FRAME` at the most, or one
	 *  frame where a frame is larger). */
	paced(bytes: number): void;
}

const frameOf = (packet: EncodedPacket, resolution: number): Frame => ({
	seq: packet.sequenceNumber,
	pts: unitsOf(packet.timestamp, resolution),
	duration: unitsOf(packet.duration, resolution),
	key: packet.type === 'key',
});

/** How many restarts for one frame before the decoder is judged unable to give it. */
const RESTARTS_PER_FRAME = 2;

/** A wanted frame: what to decode, how many more after it to have ready, how many after it the ring has room for, and
 *  whether a playing clock moves on meanwhile. */
interface Want {
	frame: Frame;
	key: number;
	ahead: number;
	room: number;
	playing: boolean;
}

/** How a frame is wanted (`want`). */
type Wanting = Omit<Want, 'frame' | 'key'>;

export class FilmDecoder {
	readonly index: FrameIndex;
	readonly #film: Film;
	/** Hands a decoded frame on; it must close the frame before it returns. */
	readonly #onFrame: (frame: Frame, image: VideoFrame) => void;
	readonly #probe: DecoderProbe | null;
	/** Whether a frame is held where it can be drawn (the ring). */
	readonly #held: (frame: Frame) => boolean;
	/** How many frames after `frame` are held. */
	readonly #heldAfter: (frame: Frame) => number;
	/** The film cannot be decoded here: why, in words its holder shows. */
	readonly #onFail: (reason: string) => void;
	#decoder: VideoDecoder | null = null;
	/** Whether the decoder was configured and not emptied since. */
	#ready = false;
	#from: number | null = null;
	/** The keyframe the last restart was asked for, when it started at an earlier one (`DecoderState.toward`). */
	#toward: number | null = null;
	#fed: Frame | null = null;
	#out: Frame | null = null;
	#packets: AsyncGenerator<EncodedPacket, void, unknown> | null = null;
	/** The file's last packet was fed, and the decoder emptied. */
	#ended = false;
	/** Frames fed and not out yet, by their time in the track's units (their chunk's timestamp), oldest first among those
	 *  sharing one. */
	readonly #pending = new Map<number, Frame[]>();
	/** Keyframe packets met, metadata only, by `seq`: where a group is read from. */
	readonly #keys = new Map<number, EncodedPacket>();
	#want: Want | null = null;
	/** The frame the restarts are counted for, and how many it has had. */
	#restarted: { seq: number; times: number } | null = null;
	#running = false;
	#closed = false;
	/** What one frame counts against `FEED_BYTES_PER_FRAME` (`frameCost`). */
	readonly #frameBytes: number;
	/** The bytes of frames fed since this animation frame began, and the next animation frame asked for, which starts the
	 *  count again. */
	#fedBytes = 0;
	/** Takes back the animation frame asked for the next feed, while one is. */
	#nextFrame: (() => void) | null = null;
	/** Asks an animation frame of the window the film is shown in. */
	readonly #frames: (callback: FrameRequestCallback) => () => void;
	/** Wakes the feed when the decoder gives a frame or takes a chunk, or the next animation frame begins. */
	#wake: (() => void) | null = null;
	/** The failure, once there is one: the decoder is put away with it. */
	error: string | null = null;

	constructor(
		film: Film,
		{
			onFrame,
			held,
			heldAfter,
			onFail,
			probe = null,
			frames,
		}: {
			onFrame: (frame: Frame, image: VideoFrame) => void;
			held: (frame: Frame) => boolean;
			heldAfter: (frame: Frame) => number;
			onFail: (reason: string) => void;
			probe?: DecoderProbe | null;
			/** Ask an animation frame of the window the film is shown in (a popped-out Player's, not the page's); the
			 *  page's where none is given. */
			frames?: (callback: FrameRequestCallback) => () => void;
		},
	) {
		this.#frames = frames ?? ((callback) => frameIn(null, callback));
		this.#film = film;
		this.#onFrame = onFrame;
		this.#held = held;
		this.#heldAfter = heldAfter;
		this.#frameBytes = frameCost(slotBytes(film.width, film.height));
		this.#probe = probe;
		this.#onFail = onFail;
		this.index = new FrameIndex(film.resolution, film.first.sequenceNumber);
		this.#keys.set(film.first.sequenceNumber, film.first);
	}

	/** The chunks waiting in the decoder now. */
	get queued(): number {
		return this.#decoder?.decodeQueueSize ?? 0;
	}

	/** The decoder, for the browser suite's hook that closes it from outside. */
	get decoder(): VideoDecoder | null {
		return this.#decoder;
	}

	// ── the table ──

	/** Read the group whose keyframe is `key` into the index, and note the next group's keyframe. */
	async #scan(key: EncodedPacket): Promise<Group> {
		const known = this.index.group(key.sequenceNumber);
		if (known) return known;
		const frames: Frame[] = [];
		let next: number | null = null;
		const resolution = this.#film.resolution;
		for await (const packet of this.#film.sink.packets(key, undefined, { metadataOnly: true })) {
			if (packet.type === 'key' && packet.sequenceNumber !== key.sequenceNumber) {
				next = packet.sequenceNumber;
				this.#keys.set(next, packet);
				break;
			}
			frames.push(frameOf(packet, resolution));
		}
		const group: Group = { key: key.sequenceNumber, next, frames };
		this.index.add(group);
		return group;
	}

	/** The keyframe packet of the group before the one keyed `key`, or null at the file's start. */
	async #previousKey(key: number): Promise<EncodedPacket | null> {
		if (key === this.#film.first.sequenceNumber) return null;
		const at = this.#keys.get(key);
		if (!at) return null;
		const packet = await this.#film.sink.getKeyPacket(at.timestamp - 1 / this.#film.resolution, {
			metadataOnly: true,
		});
		if (!packet || packet.sequenceNumber >= key) return this.#film.first;
		this.#keys.set(packet.sequenceNumber, packet);
		return packet;
	}

	/** The frame shown at `seconds` on the element's timeline: read from the table, never computed from a rate. */
	async frameAt(seconds: number): Promise<Frame | null> {
		const units = unitsOf(seconds, this.#film.resolution);
		const found = this.index.at(units);
		if (found) return found;
		const key =
			(await this.#film.sink.getKeyPacket(Math.max(seconds, 0), { metadataOnly: true })) ??
			this.#film.first;
		this.#keys.set(key.sequenceNumber, key);
		const group = await this.#scan(key);
		if (this.index.at(units) === undefined && group.next !== null) {
			const nextKey = this.#keys.get(group.next);
			if (nextKey) await this.#scan(nextKey);
		}
		if (this.index.at(units) === undefined) {
			const previous = await this.#previousKey(group.key);
			if (previous) await this.#scan(previous);
		}
		return this.index.at(units) ?? null;
	}

	/** The frame after (`step` 1) or before (-1) `frame` in presentation order; null past the file's ends. */
	async beside(frame: Frame, step: 1 | -1): Promise<Frame | null> {
		for (let tries = 0; tries < 3; tries += 1) {
			const found = this.index.beside(frame, step);
			if (found !== undefined) return found;
			const group = this.index.groupOf(frame);
			if (!group) return null;
			if (step === 1) {
				const nextKey = group.next === null ? undefined : this.#keys.get(group.next);
				if (!nextKey) return null;
				await this.#scan(nextKey);
			} else {
				const previous = await this.#previousKey(group.key);
				if (!previous) return null;
				await this.#scan(previous);
			}
		}
		return this.index.beside(frame, step) ?? null;
	}

	/** The keyframe `seq` of the group `frame` is in. */
	keyOf(frame: Frame): number {
		const group = this.index.groupOf(frame);
		if (!group) throw new RangeError(`frame ${frame.seq} is in no group read`);
		return group.key;
	}

	// ── feeding ──

	#state(): DecoderState {
		const configured = this.#decoder?.state === 'configured' && this.#ready;
		const fedGroup = this.#fed ? this.index.groupOf(this.#fed) : undefined;
		return {
			ready: configured,
			from: this.#from,
			fed: this.#fed?.seq ?? null,
			out: this.#out,
			nextKey: fedGroup?.next ?? null,
			toward: this.#toward,
		};
	}

	/**
	 * Decode until `frame` is held, and `ahead` frames after it, going on or restarting as `feed.ts` decides. A later
	 * call replaces what is wanted; the feed turns to it at its next chunk.
	 */
	want(frame: Frame, { ahead, room, playing }: Wanting): void {
		if (this.error !== null) return;
		this.#want = { frame, key: this.keyOf(frame), ahead, room, playing };
		void this.#run();
	}

	/** Whether nothing is wanted that is not held. */
	get idle(): boolean {
		return !this.#running;
	}

	#ensure(): VideoDecoder {
		const current = this.#decoder;
		if (current && current.state !== 'closed') return current;
		this.#probe?.made();
		const decoder = new VideoDecoder({
			output: (image) => this.#output(image),
			error: (error) => {
				this.#ready = false;
				// A decoder the browser reclaims (a page in the background) reports `QuotaExceededError`, and is made again at
				// the next want, as one closed from outside is. Anything else is the decoder's refusal of this film.
				if (error.name !== 'QuotaExceededError')
					this.#fail(`the browser’s decoder stopped (${error.message})`);
				this.#wake?.();
			},
		});
		decoder.addEventListener('dequeue', () => this.#wake?.());
		this.#decoder = decoder;
		this.#ready = false;
		return decoder;
	}

	#output(image: VideoFrame): void {
		const list = this.#pending.get(image.timestamp);
		const frame = list?.shift();
		if (list && list.length === 0) this.#pending.delete(image.timestamp);
		// A frame an edit list trims is decoded as a reference and never shown: it is not offered.
		if (!frame || !presented(frame) || this.#closed) {
			image.close();
			this.#wake?.();
			return;
		}
		if (this.#out === null || before(this.#out, frame)) this.#out = frame;
		if (this.#restarted?.seq === frame.seq) this.#restarted = null;
		this.#probe?.output(image);
		try {
			this.#onFrame(frame, image);
		} finally {
			this.#wake?.();
		}
	}

	/** The film cannot be decoded here: said once, and nothing more is decoded. */
	#fail(reason: string): void {
		if (this.error !== null || this.#closed) return;
		this.error = reason;
		this.#want = null;
		this.#onFail(reason);
	}

	/** Whether `frame` is shown before its own group's keyframe: a leading frame of an open group. */
	#leading(frame: Frame): boolean {
		const group = this.index.groupOf(frame);
		const key = group?.frames[0];
		return key !== undefined && frame.seq !== key.seq && before(frame, key);
	}

	/** Start the decoder again for `wanted`, whose group's keyframe is `key`: at the keyframe it can be decoded from. */
	async #restart(key: number, wanted: Frame): Promise<void> {
		const decoder = this.#ensure();
		if (decoder.state === 'configured') decoder.reset();
		decoder.configure(this.#film.config);
		this.#ready = true;
		this.#ended = false;
		this.#pending.clear();
		this.#fed = null;
		this.#out = null;
		this.#probe?.restarted();
		await this.#packets?.return();
		const from = this.#leading(wanted)
			? ((await this.#previousKey(key))?.sequenceNumber ?? key)
			: key;
		const meta = this.#keys.get(from);
		const start = meta
			? await this.#film.sink.getKeyPacket(meta.timestamp, { verifyKeyPackets: true })
			: await this.#film.sink.getFirstKeyPacket({ verifyKeyPackets: true });
		if (!start || start.sequenceNumber > from)
			throw new Error(`no keyframe at or before frame ${from} could be read`);
		this.#keys.set(start.sequenceNumber, start);
		this.#from = start.sequenceNumber;
		this.#toward = start.sequenceNumber < key ? key : null;
		this.#packets = this.#film.sink.packets(start);
	}

	/** Feed the next chunk; false at the file's end (the decoder is then emptied, once). */
	async #feedOne(): Promise<boolean> {
		const decoder = this.#decoder;
		const packets = this.#packets;
		if (!decoder || !packets || this.#ended) return false;
		const next = await packets.next();
		if (next.done) {
			this.#ended = true;
			this.#ready = false;
			this.#probe?.flushed();
			await decoder.flush().catch(() => {});
			return false;
		}
		const packet = next.value;
		const frame = frameOf(packet, this.#film.resolution);
		if (frame.key && !this.index.group(frame.seq)) {
			const meta = this.#keys.get(frame.seq) ?? packet;
			this.#keys.set(frame.seq, meta);
			await this.#scan(meta);
		}
		const list = this.#pending.get(frame.pts);
		if (list) list.push(frame);
		else this.#pending.set(frame.pts, [frame]);
		decoder.decode(
			new EncodedVideoChunk({
				type: packet.type,
				timestamp: frame.pts,
				duration: frame.duration,
				data: packet.data,
			}),
		);
		this.#fed = frame;
		this.#took();
		this.#probe?.fed(decoder.decodeQueueSize);
		return true;
	}

	/** Wait for the decoder to give a frame or take a chunk, or the next animation frame to begin; at most `ms`, where
	 *  given. */
	#tick(ms?: number): Promise<void> {
		return new Promise((resolve) => {
			const timer = ms === undefined ? null : setTimeout(done, ms);
			function done(): void {
				if (timer !== null) clearTimeout(timer);
				resolve();
			}
			this.#wake = done;
		});
	}

	/** Whether `want` is done: its frame held, and `ahead` after it, or the file ended, or the ring has no room for more
	 *  after it: those held and those on their way out of the decoder (fed and not out) fill its `room`, and feeding on
	 *  would bring frames out past the ring's window, to be let go of and decoded again. */
	#satisfied(want: Want): boolean {
		if (!this.#held(want.frame)) return false;
		if (this.#ended) return true;
		const held = this.#heldAfter(want.frame);
		if (held >= want.ahead) return true;
		let coming = 0;
		for (const frames of this.#pending.values())
			for (const f of frames) if (before(want.frame, f)) coming += 1;
		return held + coming >= want.room;
	}

	async #run(): Promise<void> {
		if (this.#running || this.#closed) return;
		this.#running = true;
		try {
			for (;;) {
				const want = this.#want;
				if (!want || this.#closed) return;
				if (this.#satisfied(want)) {
					if (this.#want === want) this.#want = null;
					continue;
				}
				// Held already, only the frames after it are wanted: going on is all there is to do, on a decoder that can.
				const held = this.#held(want.frame);
				if (held && !this.#state().ready) {
					if (this.#want === want) this.#want = null;
					continue;
				}
				const decision = held
					? ({ kind: 'go-on' } as const)
					: plan(want.frame, want.key, this.#state(), false, want.playing);
				if (decision.kind === 'restart') {
					// Counted by the frame, not by the want: playing asks for the same frame anew at every animation frame.
					const counted = this.#restarted?.seq === want.frame.seq ? this.#restarted : null;
					// Playing, a frame a restart did not bring out is passed: the clock moves on to the next one, which
					// is wanted in its turn, rather than the film being given up for a frame already behind it.
					if (want.playing && counted) {
						if (this.#want === want) this.#want = null;
						continue;
					}
					const times = (counted?.times ?? 0) + 1;
					this.#restarted = { seq: want.frame.seq, times };
					if (times > RESTARTS_PER_FRAME) {
						this.#fail(
							`the frame at ${(want.frame.pts / this.#film.resolution).toFixed(3)} s did not come out of the decoder`,
						);
						return;
					}
					await this.#restart(decision.at, want.frame);
				}
				if (!mayFeed(this.queued)) {
					await this.#tick(100);
					continue;
				}
				// Paced out: the next animation frame wakes the feed (`#took`).
				if (!paced(this.#fedBytes, this.#frameBytes)) {
					await this.#tick();
					continue;
				}
				// At the file's end every frame the decoder held came out at the flush: what is still not held was let
				// go of by the ring, and a later want restarts for it.
				if (!(await this.#feedOne()) && this.#want === want) this.#want = null;
			}
		} catch (error) {
			this.#fail(`the file could not be read (${errorText(error)})`);
		} finally {
			this.#running = false;
		}
	}

	/** A chunk was fed: counted against this animation frame, the count starting again, and the feed woken, when the next
	 *  one begins. */
	#took(): void {
		this.#fedBytes += this.#frameBytes;
		if (this.#nextFrame !== null) return;
		this.#nextFrame = this.#frames(() => {
			this.#nextFrame = null;
			this.#probe?.paced(this.#fedBytes);
			this.#fedBytes = 0;
			this.#wake?.();
		});
	}

	close(): void {
		this.#closed = true;
		this.#want = null;
		this.#nextFrame?.();
		this.#nextFrame = null;
		void this.#packets?.return();
		if (this.#decoder && this.#decoder.state !== 'closed') this.#decoder.close();
		this.#decoder = null;
		this.#pending.clear();
		this.#wake?.();
	}
}
