import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	CACHE_BYTES,
	JUMP_READ,
	LinkBytes,
	MAX_READ,
	MIN_READ,
	type LinkHolder,
} from './byte-source.ts';

const MiB = 2 ** 20;
/** The file served: byte `i` is `i % 251`, so a wrong offset reads wrong bytes. */
const SIZE = 64 * MiB;
const FILE = Uint8Array.from({ length: SIZE }, (_, i) => i % 251);

/** A request the server took: its link, the range asked, and whether the client went away before it was answered. */
interface Taken {
	link: string;
	start: number;
	end: number;
	gone: boolean;
	finished: boolean;
}

/**
 * The viewer's signed media door as the source meets it, over real HTTP: a link answers a byte range with 206, a range
 * past the file's end with 416 naming its size, or 403 once refused. `hold` keeps each answer (headers and all) until
 * the test releases it; `stall` sends the answer's first `stall` bytes and keeps the rest; `cut` sends the first `cut`
 * bytes of the next `cuts` answers and 50 ms on drops the connection; `most` answers at most that many bytes of a range, as
 * a server may; `whole` answers 200 with the whole file, as a server that ignores the range does; `says` is what it says of
 * the file on a link.
 */
class Door {
	readonly taken: Taken[] = [];
	readonly refused = new Set<string>();
	file = FILE;
	hold = false;
	stall: number | null = null;
	cut: number | null = null;
	cuts = Infinity;
	most: number | null = null;
	whole = false;
	says: (link: string) => Record<string, string> = () => ({});
	readonly #held: { start: number; go: () => void }[] = [];
	#server: Server | null = null;
	origin = '';

	async start(): Promise<void> {
		const server = createServer((request, response) => this.#answer(request, response));
		await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
		this.#server = server;
		this.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}

	async stop(): Promise<void> {
		const server = this.#server;
		if (!server) return;
		this.#server = null;
		this.release();
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}

	/** Answer every held request. */
	release(): void {
		for (const held of this.#held.splice(0)) held.go();
	}

	/** Answer the held request for `start` alone. */
	releaseAt(start: number): void {
		const at = this.#held.findIndex((held) => held.start === start);
		this.#held.splice(at, 1)[0]?.go();
	}

	/** Requests taken and not answered in full, nor given up by the client. */
	get open(): Taken[] {
		return this.taken.filter((t) => !t.finished && !t.gone);
	}

	#answer(request: IncomingMessage, response: ServerResponse): void {
		const link = request.url ?? '';
		const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
		if (!range) {
			response.writeHead(400).end();
			return;
		}
		const taken: Taken = {
			link,
			start: Number(range[1]),
			end: Number(range[2]) + 1,
			gone: false,
			finished: false,
		};
		this.taken.push(taken);
		response.on('close', () => {
			if (!response.writableFinished) taken.gone = true;
		});
		const go = (): void => {
			const size = this.file.length;
			if (this.refused.has(link)) {
				taken.finished = true;
				response.writeHead(403).end('the media URL expired');
				return;
			}
			if (this.whole) {
				response.writeHead(200, { 'content-length': String(size) });
				response.end(this.file, () => (taken.finished = true));
				return;
			}
			if (taken.start >= size) {
				taken.finished = true;
				response.writeHead(416, { 'content-range': `bytes */${size}` }).end();
				return;
			}
			const last = Math.min(taken.end, size, this.most === null ? size : taken.start + this.most);
			response.writeHead(206, {
				'content-range': `bytes ${taken.start}-${last - 1}/${size}`,
				'content-length': String(last - taken.start),
				...this.says(link),
			});
			const body = this.file.subarray(taken.start, last);
			if (this.cut !== null && this.cuts > 0 && this.cut < body.length) {
				this.cuts -= 1;
				response.write(body.subarray(0, this.cut), () => setTimeout(() => response.destroy(), 50));
				return;
			}
			if (this.stall !== null && this.stall < body.length) {
				response.write(body.subarray(0, this.stall));
				return;
			}
			response.end(body, () => (taken.finished = true));
		};
		if (this.hold) this.#held.push({ start: taken.start, go });
		else go();
	}
}

/** A link holder serving `path` on `door`, signing `renewed` when the server refuses it (after `wait` ms) and serving
 *  that from then on. */
function holder(door: Door, path: string, renewed: string | null = null, wait = 0) {
	const calls = { renew: 0 };
	let serving = path;
	const link: LinkHolder = {
		serving: () => Promise.resolve(`${door.origin}${serving}`),
		renew: async () => {
			calls.renew += 1;
			await new Promise((done) => setTimeout(done, wait));
			if (renewed === null) return null;
			serving = renewed;
			return `${door.origin}${renewed}`;
		},
	};
	return { link, calls };
}

/** Wait until `ready` holds, a turn of the event loop at a time. */
async function until(ready: () => boolean): Promise<void> {
	for (let i = 0; i < 500 && !ready(); i += 1) await new Promise((done) => setTimeout(done, 2));
	expect(ready()).toBe(true);
}

const expected = (start: number, end: number): Uint8Array => FILE.slice(start, end);
const ranges = (taken: Taken[]): number[][] => taken.map((t) => [t.start, t.end]);

let door: Door;
let bytes: LinkBytes | null;

beforeEach(async () => {
	door = new Door();
	await door.start();
	bytes = null;
});

afterEach(async () => {
	bytes?.dispose();
	await door.stop();
});

/** A source on `/film`, its size read. */
async function opened(): Promise<LinkBytes> {
	const source = new LinkBytes(holder(door, '/film').link);
	bytes = source;
	await source.size();
	return source;
}

describe('LinkBytes', () => {
	it('reads the file’s size and first bytes in one ranged request', async () => {
		const source = await opened();
		expect(await source.read(0, 64)).toEqual(expected(0, 64));
		expect(ranges(door.taken)).toEqual([[0, JUMP_READ]]);
	});

	it('starts a far read’s own request for its bytes at once while a sequential read waits on another', async () => {
		const source = await opened();
		// Read on from the start: the next request, twice the first, then the one after it, held: a play's reads.
		await source.read(JUMP_READ, JUMP_READ + 100);
		door.hold = true;
		const at = 3 * JUMP_READ;
		const near = source.read(at, at + 100);
		await until(() => door.open.length === 1);
		// A jump 16 MiB in: its request goes out now, for its own bytes, not for those between.
		const far = 16 * MiB + 12_345;
		const jumped = source.read(far, far + 1000);
		await until(() => door.open.length === 2);
		expect(ranges(door.open)).toEqual([
			[at, at + 4 * JUMP_READ],
			[far, far + JUMP_READ],
		]);
		door.releaseAt(far);
		expect(await jumped).toEqual(expected(far, far + 1000));
		// The near read still waits on its own request, which the jump did not cancel.
		expect(door.open.map((t) => t.start)).toEqual([at]);
		door.release();
		expect(await near).toEqual(expected(at, at + 100));
		expect(door.taken.filter((t) => t.start > at && t.start < far)).toEqual([]);
	});

	it('asks twice the last request going on from it, up to its most, and no byte past the file’s end', async () => {
		const source = await opened();
		const step = 256 * 1024;
		for (let at = 0; at < SIZE; at += step)
			expect(Buffer.from(await source.read(at, at + step)).equals(expected(at, at + step))).toBe(
				true,
			);
		// From the first request's size, doubling to the most, until the file's end, the last cut at it.
		const sizes = door.taken.map((t) => t.end - t.start);
		expect(sizes.slice(0, 4)).toEqual([JUMP_READ, 2 * JUMP_READ, 4 * JUMP_READ, MAX_READ]);
		expect(sizes.slice(4, -1).every((s) => s === MAX_READ)).toBe(true);
		expect(door.taken.at(-1)?.end).toBe(SIZE);
		expect(door.taken.every((t, i) => i === 0 || t.start === door.taken[i - 1]?.end)).toBe(true);
	});

	it('starts the next request where the current one ends once a read passes its middle', async () => {
		const source = await opened();
		await source.read(JUMP_READ / 2 - 100, JUMP_READ / 2 - 50);
		expect(ranges(door.taken)).toEqual([[0, JUMP_READ]]);
		// The first request's bytes all in, so the read past the middle is answered from them at once.
		await until(() => source.inFlight === 0);
		// Past the middle: the next request goes out with no read waiting on it.
		expect(source.read(JUMP_READ / 2, JUMP_READ / 2 + 50)).toEqual(
			expected(JUMP_READ / 2, JUMP_READ / 2 + 50),
		);
		await until(() => door.taken.length === 2);
		expect(ranges(door.taken)).toEqual([
			[0, JUMP_READ],
			[JUMP_READ, 3 * JUMP_READ],
		]);
	});

	it('serves a repeat and a read near it from what it holds, with no request', async () => {
		const source = await opened();
		const far = 9 * MiB;
		expect(await source.read(far, far + 4096)).toEqual(expected(far, far + 4096));
		const asked = door.taken.length;
		// Held: answered at once, not as a promise.
		const again = source.read(far, far + 4096);
		expect(again).toBeInstanceOf(Uint8Array);
		expect(again).toEqual(expected(far, far + 4096));
		expect(await source.read(far + 60_000, far + 61_000)).toEqual(
			expected(far + 60_000, far + 61_000),
		);
		expect(door.taken.length).toBe(asked);
	});

	it('answers two reads in one request’s range from one GET', async () => {
		const source = await opened();
		door.hold = true;
		const far = 20 * MiB;
		const first = source.read(far, far + 100);
		const second = source.read(far + 5000, far + 5100);
		await until(() => door.open.length === 1);
		door.release();
		expect(await first).toEqual(expected(far, far + 100));
		expect(await second).toEqual(expected(far + 5000, far + 5100));
		expect(door.taken.filter((t) => t.start >= far)).toHaveLength(1);
	});

	it('reads across a held piece into a request on its way', async () => {
		const source = await opened();
		const far = 20 * MiB;
		await source.read(far, far + 100);
		await until(() => source.inFlight === 0);
		door.hold = true;
		const ahead = source.read(far + JUMP_READ, far + JUMP_READ + 20);
		await until(() => door.open.length === 1);
		const across = source.read(far + JUMP_READ - 50, far + JUMP_READ + 50);
		door.release();
		expect(await across).toEqual(expected(far + JUMP_READ - 50, far + JUMP_READ + 50));
		expect(await ahead).toEqual(expected(far + JUMP_READ, far + JUMP_READ + 20));
		expect(door.taken.filter((t) => t.start > far).map((t) => t.start)).toEqual([far + JUMP_READ]);
	});

	it('answers at once a read across two held pieces that meet', async () => {
		const source = await opened();
		const far = 20 * MiB;
		await source.read(far, far + 100);
		await until(() => source.inFlight === 0);
		await source.read(far + JUMP_READ, far + JUMP_READ + 100);
		await until(() => source.inFlight === 0);
		const across = source.read(far + JUMP_READ - 50, far + JUMP_READ + 50);
		expect(across).toBeInstanceOf(Uint8Array);
		expect(across).toEqual(expected(far + JUMP_READ - 50, far + JUMP_READ + 50));
	});

	it('asks a hole between held pieces for the hole’s bytes alone', async () => {
		const source = await opened();
		const far = 20 * MiB;
		await source.read(far, far + 100);
		const after = far + JUMP_READ + 1000;
		await source.read(after, after + 100);
		await until(() => source.inFlight === 0);
		await source.read(far + JUMP_READ, far + JUMP_READ + 20);
		expect(ranges(door.taken.slice(-1))).toEqual([[far + JUMP_READ, after]]);
	});

	it('holds no more than its bound', async () => {
		const source = await opened();
		// Reads from the end backwards, each its own request (none reads on from another): twice what the bound holds.
		const reads = Math.ceil((2 * CACHE_BYTES) / JUMP_READ);
		const at = (i: number): number => SIZE - (i + 1) * (JUMP_READ + MIN_READ + 4096);
		for (let i = 0; i < reads; i += 1) {
			expect(await source.read(at(i), at(i) + 10)).toEqual(expected(at(i), at(i) + 10));
			// Each request's whole range held before the next read, which would cancel the rest of it.
			await until(() => source.inFlight === 0);
			expect(source.held).toBeLessThanOrEqual(CACHE_BYTES);
		}
		expect(source.held).toBeGreaterThan(CACHE_BYTES - JUMP_READ);
		const asked = door.taken.length;
		// The first read's bytes were let go of: reading them again asks again.
		await source.read(at(0), at(0) + 10);
		expect(door.taken.length).toBe(asked + 1);
	});

	it('lets the least recently read go first, not the first held', async () => {
		const source = await opened();
		const at = (i: number): number => SIZE - (i + 1) * (JUMP_READ + MIN_READ + 4096);
		const read = async (i: number) => {
			expect(await source.read(at(i), at(i) + 10)).toEqual(expected(at(i), at(i) + 10));
			await until(() => source.inFlight === 0);
		};
		// The bound filled with the first request's piece and as many more, then the first of those read again.
		const fill = CACHE_BYTES / JUMP_READ - 1;
		for (let i = 0; i < fill; i += 1) await read(i);
		await read(0);
		// Two more: the first request's piece and the second read's let go of, never the one just read again.
		await read(fill);
		await read(fill + 1);
		const asked = door.taken.length;
		await read(0);
		expect(door.taken.length).toBe(asked);
		await read(1);
		expect(door.taken.length).toBe(asked + 1);
	});

	it('keeps of a cancelled request only the memory of what it brought', async () => {
		const source = await opened();
		door.stall = 4096;
		// Twenty far reads, each cancelling the one before while its body has brought 4 KiB of its range.
		for (let i = 0; i < 20; i += 1) {
			const at = 2 * MiB + i * 3 * MiB;
			expect(await source.read(at, at + 100)).toEqual(expected(at, at + 100));
		}
		await until(() => source.inFlight <= 1);
		expect(source.held).toBeLessThanOrEqual(JUMP_READ + 20 * 4096);
	});

	it('reads on where the server answers less of a range than asked', async () => {
		const source = await opened();
		door.most = 64 * 1024;
		const start = 5 * MiB;
		expect(await source.read(start, start + 200_000)).toEqual(expected(start, start + 200_000));
		expect(door.taken.slice(1).map((t) => t.start)).toEqual([
			start,
			start + 65_536,
			start + 131_072,
			start + 196_608,
		]);
	});

	it('reads on where the server answers less of a range than asked, for a read that waited on it past where its answer ends', async () => {
		const source = await opened();
		door.most = 64 * 1024;
		door.hold = true;
		const far = 20 * MiB;
		const first = source.read(far, far + 100);
		await until(() => door.open.length === 1);
		// Inside the range asked, past the part the server will answer: it waits on the same request.
		const past = source.read(far + 200_000, far + 200_100);
		door.hold = false;
		door.release();
		expect(await first).toEqual(expected(far, far + 100));
		expect(await past).toEqual(expected(far + 200_000, far + 200_100));
	});

	it('reads its own bytes, not the failure, for a read that waited on an answer shorter than asked which then failed', async () => {
		const source = await opened();
		door.most = 64 * 1024;
		door.cut = 4096;
		door.cuts = 1;
		door.hold = true;
		const far = 20 * MiB;
		const first = source.read(far, far + 100);
		await until(() => door.open.length === 1);
		// It joins the request, past where the answer will end; the answer then breaks off after its first 4096 bytes.
		const past = source.read(far + 200_000, far + 200_100);
		door.hold = false;
		door.release();
		expect(await first).toEqual(expected(far, far + 100));
		expect(await past).toEqual(expected(far + 200_000, far + 200_100));
	});

	it('asks for its own bytes as soon as the answer it waited on says it ends before them, not once that answer is in', async () => {
		const source = await opened();
		door.most = 64 * 1024;
		door.hold = true;
		const far = 20 * MiB;
		const first = source.read(far, far + 100);
		await until(() => door.open.length === 1);
		const past = source.read(far + 200_000, far + 200_100);
		// Each answer brings its first 1000 bytes and no more: the answer the second read waited on never ends.
		door.stall = 1000;
		door.hold = false;
		door.release();
		expect(await first).toEqual(expected(far, far + 100));
		await until(() => door.taken.some((t) => t.start === far + 200_000));
		expect(await past).toEqual(expected(far + 200_000, far + 200_100));
	});

	it('refuses a read past the file’s end, as it learns the size and at once once it knows it', async () => {
		const source = new LinkBytes(holder(door, '/film').link);
		bytes = source;
		await expect(source.read(SIZE - 10, SIZE + 10)).rejects.toThrow(RangeError);
		expect(door.taken.every((t) => t.start < SIZE)).toBe(true);
		expect(() => source.read(SIZE - 10, SIZE + 10)).toThrow(RangeError);
		expect(await source.read(SIZE - 10, SIZE)).toEqual(expected(SIZE - 10, SIZE));
	});

	it('says an empty file is empty', async () => {
		door.file = new Uint8Array(0);
		bytes = new LinkBytes(holder(door, '/film').link);
		await expect(bytes.size()).rejects.toThrow('the file is empty');
	});

	it('reads the size again after a first read failed', async () => {
		door.refused.add('/film');
		const source = new LinkBytes(holder(door, '/film').link);
		bytes = source;
		await expect(source.size()).rejects.toThrow(/403/);
		door.refused.delete('/film');
		expect(await source.size()).toBe(SIZE);
	});

	it('asks for a fresh link once when the server refuses the one held, and reads through it', async () => {
		door.refused.add('/old');
		const { link, calls } = holder(door, '/old', '/new');
		bytes = new LinkBytes(link);
		expect(await bytes.size()).toBe(SIZE);
		expect(await bytes.read(100, 200)).toEqual(expected(100, 200));
		expect(calls.renew).toBe(1);
		expect(door.taken.map((t) => t.link)).toEqual(['/old', '/new']);
	});

	it('renews once for two requests refused together', async () => {
		const { link, calls } = holder(door, '/old', '/new', 20);
		const source = new LinkBytes(link);
		bytes = source;
		await source.size();
		door.refused.add('/old');
		const far = 20 * MiB;
		const reads = [source.read(far, far + 10), source.read(far + 5 * MiB, far + 5 * MiB + 10)];
		expect(await Promise.all(reads)).toEqual([
			expected(far, far + 10),
			expected(far + 5 * MiB, far + 5 * MiB + 10),
		]);
		expect(calls.renew).toBe(1);
		expect(door.taken.slice(1).map((t) => t.link)).toEqual(['/old', '/old', '/new', '/new']);
	});

	it('sends a request refused after another renewed the link to the renewed one, renewing no more', async () => {
		const { link, calls } = holder(door, '/old', '/new');
		const source = new LinkBytes(link);
		bytes = source;
		await source.size();
		door.refused.add('/old');
		door.hold = true;
		const far = 20 * MiB;
		const first = source.read(far, far + 10);
		const second = source.read(far + 5 * MiB, far + 5 * MiB + 10);
		await until(() => door.open.length === 2);
		door.hold = false;
		door.releaseAt(far);
		expect(await first).toEqual(expected(far, far + 10));
		door.releaseAt(far + 5 * MiB);
		expect(await second).toEqual(expected(far + 5 * MiB, far + 5 * MiB + 10));
		expect(calls.renew).toBe(1);
	});

	it('fails a read, naming the refusal, when the fresh link is refused too', async () => {
		door.refused.add('/old');
		door.refused.add('/new');
		const { link, calls } = holder(door, '/old', '/new');
		bytes = new LinkBytes(link);
		await expect(bytes.size()).rejects.toThrow(/403/);
		expect(calls.renew).toBe(1);
		expect(door.taken.map((t) => t.link)).toEqual(['/old', '/new']);
	});

	it('fails a read the server answers with the whole file, naming the status and the range asked', async () => {
		door.whole = true;
		bytes = new LinkBytes(holder(door, '/film').link);
		await expect(bytes.size()).rejects.toThrow(
			`the file’s server answered 200 to a read of bytes 0–${JUMP_READ - 1}`,
		);
	});

	it.each([
		['another size', FILE.subarray(0, 48 * MiB), '"one"'],
		['its own size, under another tag', FILE, '"two"'],
	])('joins no part of a file of %s that replaced it to the one it reads', async (_, file, tag) => {
		door.says = () => ({ etag: '"one"', 'cache-control': 'private, no-cache' });
		const source = await opened();
		door.file = file;
		door.says = () => ({ etag: tag, 'cache-control': 'private, no-cache' });
		const far = 20 * MiB;
		await expect(source.read(far, far + 100)).rejects.toThrow('it was replaced by another');
	});

	it('reads on what its table holds through a link renewed at a later version, whose tag is another', async () => {
		const { link } = holder(door, '/at-one', '/at-two');
		door.says = (link) => ({
			etag: `"${link}"`,
			'cache-control': 'private, max-age=300, immutable',
		});
		bytes = new LinkBytes(link);
		await bytes.size();
		door.refused.add('/at-one');
		const far = 20 * MiB;
		expect(await bytes.read(far, far + 100)).toEqual(expected(far, far + 100));
	});

	it('fails a read the network fails', async () => {
		const origin = door.origin;
		await door.stop();
		bytes = new LinkBytes({
			serving: () => Promise.resolve(`${origin}/film`),
			renew: () => Promise.resolve(null),
		});
		await expect(bytes.size()).rejects.toThrow(TypeError);
	});

	it('asks once more from where a body failed part way, and fails the read on a second failure', async () => {
		const source = await opened();
		const far = 20 * MiB;
		door.cut = 4096;
		door.cuts = 1;
		expect(await source.read(far, far + 100_000)).toEqual(expected(far, far + 100_000));
		expect(door.taken.slice(1).map((t) => t.start)).toEqual([far, far + 4096]);
		const again = 40 * MiB;
		door.cuts = Infinity;
		await expect(source.read(again, again + 100_000)).rejects.toThrow();
		expect(door.taken.slice(3).map((t) => t.start)).toEqual([again, again + 4096]);
	});

	it('rejects a waiting read when the film is closed, and cancels its request', async () => {
		const source = await opened();
		door.hold = true;
		const far = 20 * MiB;
		const waiting = source.read(far, far + 100);
		await until(() => door.open.length === 1);
		source.dispose();
		await expect(waiting).rejects.toThrow('the film was closed');
		await until(() => door.taken.at(-1)?.gone === true);
	});

	it('cancels the read-ahead nobody waits on when a read elsewhere starts its own request', async () => {
		const source = await opened();
		// The read's bytes come at once, the rest of its request never: a read-ahead left in flight.
		door.stall = 4096;
		const start = 2 * MiB;
		expect(await source.read(start, start + 100)).toEqual(expected(start, start + 100));
		expect(door.open.map((t) => t.start)).toEqual([start]);
		expect(source.inFlight).toBe(1);
		door.stall = null;
		const far = 20 * MiB;
		expect(await source.read(far, far + 100)).toEqual(expected(far, far + 100));
		await until(() => door.taken[1]?.gone === true && source.inFlight === 0);
		expect(door.open).toEqual([]);
		// What the abandoned request had brought is kept.
		const asked = door.taken.length;
		expect(await source.read(start + 1000, start + 2000)).toEqual(
			expected(start + 1000, start + 2000),
		);
		expect(door.taken.length).toBe(asked);
	});
});
