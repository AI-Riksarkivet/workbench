import type { Page } from '@playwright/test';
import { Binary, Bool, Float64, Int32, Int64, Utf8 } from 'apache-arrow';
import { BANDS, TILE_COLUMNS } from '../src/lib/media/time/spectrogram/spectrogram.ts';
import { answerBytes, tableOf } from './arrow-answer';

// A recording's spectrogram as the viewer's doors answer it (`viewer.services.spectrogram`): its plan, and its tiles of
// 96 bands by up to 4,096 columns, a byte a cell, column after column. Generated here for the specs that read the lane's
// pixels; what `derive` builds from real sound is held by its own suite on generated tones.

const ARROW = 'application/vnd.apache.arrow.stream';
/** The most columns a coarse level holds (`workbench.derived_media.COARSE_COLUMNS`): the server's, which the app never
 *  reads (its plan names the coarse level). */
const COARSE_COLUMNS = 16_384;

/** A plan: a recording of `seconds` at `sampleRate`, with `derive`'s base column of a hundredth of a second. */
export interface Plan {
	seconds: number;
	sampleRate: number;
	audio: boolean;
}

const samplesPerColumn = (sampleRate: number): number => Math.ceil(sampleRate / 100);
const columnsOf = (plan: Plan): number =>
	plan.audio ? Math.ceil((plan.seconds * plan.sampleRate) / samplesPerColumn(plan.sampleRate)) : 0;
const levelColumns = (columns: number, level: number): number => Math.ceil(columns / 2 ** level);
/** The finest level built whole: the first whose columns are within `COARSE_COLUMNS`. */
const coarseOf = (columns: number): number => {
	let level = 0;
	while (levelColumns(columns, level) > COARSE_COLUMNS) level += 1;
	return level;
};
/** The levels `derive` builds: from the base to the first that fits one tile, and at least to its coarse level
 *  (`workbench.derived_media.levels_of`). */
/** The coarse level of `plan`'s spectrogram: a tile finer than it is a decode of its stretch. */
export const coarseLevel = (plan: Plan): number => coarseOf(columnsOf(plan));
const levelsOf = (columns: number): number => {
	let level = 0;
	while (levelColumns(columns, level) > TILE_COLUMNS) level += 1;
	return Math.max(level + 1, coarseOf(columns) + 1);
};

function planBytes(plan: Plan): Uint8Array {
	const spc = plan.audio ? samplesPerColumn(plan.sampleRate) : 0;
	return answerBytes(
		tableOf(
			[
				{
					duration: plan.seconds,
					decoded: plan.audio ? plan.seconds : 0,
					sample_rate: plan.audio ? plan.sampleRate : 0,
					samples_per_column: BigInt(spc),
					window: BigInt(spc * 4),
					bands: plan.audio ? BANDS : 0,
					low_hz: 0,
					high_hz: plan.audio ? plan.sampleRate / 2 : 0,
					floor_db: -100,
					columns: BigInt(columnsOf(plan)),
					levels: plan.audio ? levelsOf(columnsOf(plan)) : 0,
					coarse_level: plan.audio ? coarseOf(columnsOf(plan)) : 0,
					tile_columns: TILE_COLUMNS,
					audio: plan.audio,
					cut: null,
				},
			],
			{
				types: {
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
				},
			},
		),
	);
}

function tileBytes(level: number, tile: number, cells: Uint8Array): Uint8Array {
	return answerBytes(
		tableOf([{ level, tile: BigInt(tile), columns: cells.length / BANDS, cut: null, cells }], {
			types: {
				level: new Int32(),
				tile: new Int64(),
				columns: new Int32(),
				cut: new Utf8(),
				cells: new Binary(),
			},
		}),
	);
}

/** The tiles the page asked for, by `level/tile`, in order. */
export interface TileAsks {
	asked: string[];
}

/** Every document's spectrogram is `plan`'s, each tile's cells `cell(level, column, band)` (a level's column, from the
 *  recording's start). */
export async function serveSpectrogram(
	page: Page,
	plan: Plan,
	cell: (level: number, column: number, band: number) => number,
): Promise<TileAsks> {
	const asks: TileAsks = { asked: [] };
	const body = Buffer.from(planBytes(plan));
	await page.route(
		/\/api\/viewer\/api\/datasets\/[^/?]*\/documents\/[^/?]*\/spectrogram(\?.*)?$/,
		(route) => route.fulfill({ body, contentType: ARROW }),
	);
	await page.route(
		/\/api\/viewer\/api\/datasets\/[^/?]*\/documents\/[^/?]*\/spectrogram\/[^/?]*\/[^/?]*(\?.*)?$/,
		(route) => {
			const [level = 0, tile = 0] = new URL(route.request().url()).pathname
				.split('/')
				.slice(-2)
				.map(Number);
			asks.asked.push(`${level}/${tile}`);
			const first = tile * TILE_COLUMNS;
			const columns = Math.max(
				0,
				Math.min(TILE_COLUMNS, levelColumns(columnsOf(plan), level) - first),
			);
			const cells = new Uint8Array(columns * BANDS);
			for (let c = 0; c < columns; c += 1)
				for (let b = 0; b < BANDS; b += 1) cells[c * BANDS + b] = cell(level, first + c, b);
			return route.fulfill({
				body: Buffer.from(tileBytes(level, tile, cells)),
				contentType: ARROW,
			});
		},
	);
	return asks;
}
