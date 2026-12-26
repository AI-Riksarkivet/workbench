import { Rows } from '@workbench/arrow/rows';
import { Binary, Bool, Float64, Int32, Int64, Table, Utf8, vectorFromArray } from 'apache-arrow';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Answer } from '../answer.ts';
import {
	bandUnder,
	bandOf,
	cellAt,
	drawn,
	levelOf,
	pitchOf,
	pitchTicks,
	levelFor,
	planOf,
	tileOf,
	TileSlots,
	wanted,
	BANDS,
	TILE_COLUMNS,
	TILE_LAYERS,
	type SpectrogramPlan,
	type SpectrogramTile,
	type TileKey,
} from './spectrogram.ts';
import { RETRY_MS, TileReads, type ReadTile } from './tiles.ts';

/** The viewer's plan of three hours at 48 kHz: 1,080,000 base columns of 480 samples, ten levels, five kept. */
const plan: SpectrogramPlan = {
	duration: 10_800,
	decoded: 10_800,
	sampleRate: 48_000,
	samplesPerColumn: 480,
	bands: BANDS,
	lowHz: 0,
	highHz: 24_000,
	floorDb: -100,
	columns: 1_080_000,
	levels: 10,
	coarseLevel: 5,
	audio: true,
	cut: null,
};

const planRows = (over: Record<string, unknown> = {}): Rows => {
	const row = {
		duration: 10_800,
		decoded: 10_800,
		sample_rate: 48_000,
		samples_per_column: 480n,
		window: 2048n,
		bands: BANDS,
		low_hz: 0,
		high_hz: 24_000,
		floor_db: -100,
		columns: 1_080_000n,
		levels: 10,
		coarse_level: 5,
		tile_columns: TILE_COLUMNS,
		audio: true,
		cut: null,
		...over,
	};
	const types = {
		duration: new Float64(),
		decoded: new Float64(),
		sample_rate: new Int32(),
		samples_per_column: new Int64(),
		window: new Int64(),
		bands: new Int32(),
		low_hz: new Float64(),
		high_hz: new Float64(),
		floor_db: new Float64(),
		columns: new Int64(),
		levels: new Int32(),
		coarse_level: new Int32(),
		tile_columns: new Int32(),
		audio: new Bool(),
		cut: new Utf8(),
	};
	return new Rows(
		new Table(
			Object.fromEntries(
				Object.entries(types).map(([name, type]) => [
					name,
					vectorFromArray([row[name as keyof typeof row]], type),
				]),
			),
		),
	);
};

describe('a spectrogram’s plan and tiles as the viewer answers them', () => {
	it('reads the plan, and refuses one whose bands are not 96 or whose cut is no bound', () => {
		expect(planOf(planRows())).toEqual(plan);
		expect(planOf(planRows({ bands: 64 }))).toBeNull();
		expect(planOf(planRows({ cut: 'weather' }))).toBeNull();
		expect(planOf(planRows({ cut: 'time' }))?.cut).toBe('time');
		// Tiles of another length than the shader reads them by.
		expect(planOf(planRows({ tile_columns: 2048 }))).toBeNull();
	});

	it('reads a tile whose cells are 96 bytes a column, and refuses one whose cells are not', () => {
		const tile = (columns: number, cells: number): Rows =>
			new Rows(
				new Table({
					level: vectorFromArray([3], new Int32()),
					tile: vectorFromArray([2n], new Int64()),
					columns: vectorFromArray([columns], new Int32()),
					cut: vectorFromArray([null], new Utf8()),
					cells: vectorFromArray([new Uint8Array(cells)], new Binary()),
				}),
			);
		expect(tileOf(tile(10, 960))).toMatchObject({ level: 3, tile: 2, columns: 10, cut: null });
		expect(tileOf(tile(10, 959))).toBeNull();
		expect(tileOf(tile(TILE_COLUMNS + 1, (TILE_COLUMNS + 1) * BANDS))).toBeNull();
	});
});

describe('the tiles a view draws from', () => {
	it('are of the finest level whose column is no narrower than a device column, the plan’s coarsest at the most', () => {
		expect([0.5, 1, 1.5, 2, 3, 675, 1e9].map((per) => levelFor(plan, per))).toEqual([
			0, 0, 1, 1, 2, 9, 9,
		]);
	});

	it('are its level’s over its stretch and every coarser level’s, finest first', () => {
		// Base columns 8,000 to 9,000 at level 0: tile 1 (4,096 to 8,191) and tile 2; one tile a level above.
		const keys = wanted(plan, 8_000, 9_000, 0).map(({ level, tile }) => `${level}/${tile}`);
		expect(keys).toEqual([
			'0/1',
			'0/2',
			'1/0',
			'1/1',
			'2/0',
			'3/0',
			'4/0',
			'5/0',
			'6/0',
			'7/0',
			'8/0',
			'9/0',
		]);
		// Past the recording's end, nothing.
		expect(wanted(plan, 2_000_000, 2_000_100, 0)).toEqual([]);
	});

	it('are drawn from the finest held, and a tile not held is stood in for by the coarser one that is', () => {
		const slots = new TileSlots(4);
		const keep = new Set<string>();
		expect(slots.place({ level: 2, tile: 0 }, TILE_COLUMNS, keep)).toBe(0);
		expect(slots.place({ level: 0, tile: 2 }, TILE_COLUMNS, keep)).toBe(1);
		const keys = wanted(plan, 8_000, 9_000, 0);
		expect(drawn(keys, slots)).toEqual([
			[0, 2, 1, TILE_COLUMNS],
			[2, 0, 0, TILE_COLUMNS],
		]);
	});

	it('are held in a bounded set of layers, the least recently drawn given up first and never one the view wants', () => {
		const slots = new TileSlots(2);
		const a = { level: 0, tile: 0 };
		const b = { level: 0, tile: 1 };
		const c = { level: 0, tile: 2 };
		slots.place(a, 1, new Set());
		slots.place(b, 1, new Set());
		// `a` drawn since `b` was placed: `b` is the least recently drawn, and goes for `c`.
		slots.held(a);
		expect(slots.place(c, 1, new Set())).toBe(1);
		expect([slots.held(a)?.layer, slots.held(b), slots.held(c)?.layer]).toEqual([0, null, 1]);
		// Every layer holds a tile the view wants: nothing is given up, and the new one waits.
		expect(slots.place(b, 1, new Set(['0/0', '0/2']))).toBeNull();
	});
});

describe('the band under the pointer', () => {
	// A lane of 96 CSS pixels, a band to a pixel row, its foot at 196: band b is drawn in the row [195 - b, 196 - b), in
	// every device pixel whose centre lies in it, as the strip's shader chooses a fragment's band.
	it.each([1, 2])(
		'is the band drawn in the pixel the pointer is in, at its edge as in its middle (ratio %s)',
		(ratio) => {
			for (const band of [0, 33, 95]) {
				const row = 195 - band;
				expect([bandUnder(row, 100, 96, ratio), bandUnder(row + 0.5, 100, 96, ratio)]).toEqual([
					band,
					band,
				]);
			}
		},
	);

	it('follows the device pixel the pointer is in where a band is shorter than one', () => {
		// 96 bands in 48 CSS pixels at ratio 2: each device row a band.
		expect([
			bandUnder(100, 100, 48, 2),
			bandUnder(100.5, 100, 48, 2),
			bandUnder(147.5, 100, 48, 2),
		]).toEqual([95, 94, 0]);
		// At 1.25 the device pixel holding CSS 195 reaches up to 194.4, and its centre, in band 1's row, decides it.
		expect([bandUnder(195, 100, 96, 1.25), bandUnder(195.5, 100, 96, 1.25)]).toEqual([1, 0]);
	});
});

describe('a pitch’s band', () => {
	it('is the band whose centre on the mel scale is nearest it, the lowest at 0', () => {
		// 16 kHz: bands from 0 to 8 kHz; 1 kHz lies in band 33, as `derive` puts it.
		const narrow = { ...plan, sampleRate: 16_000, highHz: 8_000 };
		expect([bandOf(narrow, 0), bandOf(narrow, 1_000), bandOf(narrow, 8_000)]).toEqual([0, 33, 95]);
	});
});

/** A reader whose answers the test gives, a read at a time, and what it was asked and gave up. */
function reader() {
	const asked: string[] = [];
	const aborted: string[] = [];
	const answers = new Map<string, (answer: Answer<SpectrogramTile>) => void>();
	const read: ReadTile = (level, tile, signal) =>
		new Promise((done) => {
			const name = `${level}/${tile}`;
			asked.push(name);
			signal.addEventListener('abort', () => aborted.push(name));
			answers.set(name, done);
		});
	const tileOk = (name: string, cut: SpectrogramTile['cut'] = null): Answer<SpectrogramTile> => {
		const [level = 0, tile = 0] = name.split('/').map(Number);
		return { ok: true, data: { level, tile, columns: 0, cells: new Uint8Array(0), cut } };
	};
	/** Answers the read of `name` and lets its settling run. */
	const answer = async (name: string, given: Answer<SpectrogramTile> = tileOk(name)) => {
		answers.get(name)?.(given);
		for (let i = 0; i < 3; i += 1) await Promise.resolve();
	};
	return { asked, aborted, read, answer, tileOk };
}

const key = (name: string): TileKey => {
	const [level = 0, tile = 0] = name.split('/').map(Number);
	return { level, tile };
};

describe('the lane’s pitch scale and what a point of it holds', () => {
	const narrow = { ...plan, sampleRate: 16_000, highHz: 8_000 };

	it('names the foot, 1 kHz and 4 kHz where they lie well inside, and the top, each where its band lies', () => {
		expect(pitchTicks(narrow).map(({ label, at }) => [label, Math.round(at * 96)])).toEqual([
			['0 Hz', 0],
			['1 kHz', 34],
			['4 kHz', 73],
			['8 kHz', 96],
		]);
		// Up to 22.05 kHz both lie well inside; up to 2 kHz 4 kHz lies past the top.
		expect(pitchTicks({ ...plan, highHz: 22_050 }).map(({ label }) => label)).toEqual([
			'0 Hz',
			'1 kHz',
			'4 kHz',
			'22.1 kHz',
		]);
		expect(pitchTicks({ ...plan, highHz: 2_000 }).map(({ label }) => label)).toEqual([
			'0 Hz',
			'1 kHz',
			'2 kHz',
		]);
		// Band 33's centre is the pitch band 33 is the band of.
		expect(bandOf(narrow, pitchOf(narrow, 33))).toBe(33);
		expect(Math.round(pitchOf(narrow, 33))).toBe(993);
	});

	it('reads a point’s cell from the finest tile that has arrived over it, on the plan’s scale', () => {
		const cells = new Uint8Array(2 * BANDS);
		cells[BANDS + 33] = 204;
		const tiles = new Map<string, SpectrogramTile>([
			['1/0', { level: 1, tile: 0, columns: 2, cells, cut: null }],
		]);
		const arrived = (key: TileKey) => tiles.get(`${key.level}/${key.tile}`) ?? null;
		const keys = wanted(plan, 0, 4, 0);
		// Base column 2 is level 1's column 1: its band 33 reads 204, −20 dB on a scale from −100 dB.
		expect([
			cellAt(keys, arrived, 2, 33),
			cellAt(keys, arrived, 1, 33),
			cellAt(keys, arrived, 4, 33),
		]).toEqual([204, 0, null]);
		expect(levelOf(plan, 204)).toBeCloseTo(-20, 9);
	});
});

describe('the reads of a view’s tiles', () => {
	afterEach(() => vi.useRealTimers());

	it('read the kept coarse levels first, then the level drawn, then a level between only where the level drawn has not arrived, one decode at a time', async () => {
		const { asked, aborted, read, answer } = reader();
		// Coarse from level 3: the levels 0 to 2 are decoded a tile at a time.
		const reads = new TileReads(read, () => {}, 3);
		// The view draws level 0 over tiles 7 and 8, which level 1's tiles 3 and 4 and level 2's tile 1 and 2 cover.
		reads.want(['0/7', '0/8', '1/3', '1/4', '2/1', '2/2', '3/0', '4/0'].map(key));
		expect([asked, reads.readingFiner]).toEqual([['4/0', '3/0'], false]);
		await answer('4/0');
		await answer('3/0');
		// The level drawn next, one decode at a time, said while it is decoded.
		expect([asked, reads.readingFiner]).toEqual([['4/0', '3/0', '0/7'], true]);
		await answer('0/7');
		expect(asked.at(-1)).toBe('0/8');
		await answer('0/8');
		// The level drawn has arrived everywhere: no level between is decoded, and nothing finer is read.
		expect([asked.length, aborted, reads.readingFiner]).toEqual([4, [], false]);

		// A view of tile 9 alone, whose read is under way when the view moves on: given up, and its stand-ins read
		// only while it has not arrived.
		reads.want(['0/9', '1/4', '2/2', '3/0', '4/0'].map(key));
		expect(asked.at(-1)).toBe('0/9');
		await answer('0/9', { ok: false, status: 503, detail: 'busy' });
		// A level between, decoded while the level drawn waits: finer detail is being read all the same.
		expect([asked.slice(-2), reads.readingFiner]).toEqual([['0/9', '1/4'], true]);
		reads.want(['0/1', '3/0', '4/0'].map(key));
		expect(aborted).toEqual(['1/4']);
	});

	it('ask a refused tile again only for the reader, and a busy one again after its wait, the note said until a read succeeds', async () => {
		vi.useFakeTimers();
		const { asked, read, answer } = reader();
		let ended = 0;
		const reads = new TileReads(read, () => (ended += 1), 0);
		reads.want(['0/1', '0/2'].map(key));
		await answer('0/1', { ok: false, status: 404, detail: 'no such tile' });
		await answer('0/2', { ok: false, status: 429, detail: 'too many reads' });
		expect([reads.failure, ended]).toEqual(['too many reads', 2]);
		await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
		expect(asked).toEqual(['0/2', '0/1']);
		await vi.advanceTimersByTimeAsync(1);
		// The busy one asked again by itself once its wait has passed; the refused one not.
		expect(asked).toEqual(['0/2', '0/1', '0/2']);
		await answer('0/2', { ok: false, status: 0, detail: 'unreachable' });
		await vi.advanceTimersByTimeAsync(RETRY_MS);
		expect(asked).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(RETRY_MS);
		expect(asked).toHaveLength(4);
		const { tileOk } = reader();
		await answer('0/2', tileOk('0/2', 'time'));
		expect([reads.failure, reads.cut, reads.arrivals]).toEqual([null, 'time', 1]);
		reads.want(['0/1', '0/2'].map(key));
		await vi.runAllTimersAsync();
		expect(asked).toHaveLength(4);
		// The reader asks: the refused one too, and the one read not.
		reads.retry();
		expect(asked.slice(4)).toEqual(['0/1']);
	});

	it('keep at most a texture’s layers of tiles, and let every one go, and every read and wait, when closed', async () => {
		vi.useFakeTimers();
		const { asked, aborted, read, answer } = reader();
		const reads = new TileReads(read, () => {}, 0);
		for (let tile = 0; tile <= TILE_LAYERS; tile += 1) {
			reads.want([key(`0/${tile}`)]);
			await answer(`0/${tile}`);
		}
		// The first tile, the least recently wanted, was let go for the last.
		expect([reads.size, reads.get(key('0/0')), reads.get(key(`0/${TILE_LAYERS}`))?.tile]).toEqual([
			TILE_LAYERS,
			null,
			TILE_LAYERS,
		]);
		reads.want(['1/0', '1/1'].map(key));
		await answer('1/1', { ok: false, status: 503, detail: 'busy' });
		reads.close();
		expect(vi.getTimerCount()).toBe(0);
		await vi.runAllTimersAsync();
		expect([reads.size, aborted, asked.filter((name) => name === '1/1')]).toEqual([
			0,
			['1/0'],
			['1/1'],
		]);
	});
});
