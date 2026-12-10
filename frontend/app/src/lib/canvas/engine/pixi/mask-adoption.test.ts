import { Field, Float32, Int32, List, Table, Utf8, vectorFromArray } from 'apache-arrow';
import { Container, type Application, type Sprite } from 'pixi.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArrowDataPlugin } from './ArrowDataPlugin.ts';

// The annotation layer on a stage with no renderer: what is checked is which sprite a decoded mask's picture reaches,
// not what is drawn. The browser's bitmap is held, so a picture arrives when the test says.

/** A 5 x 7 mask as pycocotools writes it: its top row clear but for its last pixel, its bottom row full
 *  (`mask-rle.test.ts`). */
const PAINTED = '4113003MN0O031OO';

/** Masks of `ids`, each the 5 x 7 mask (or one of the same counts stated as `size`) over a box twice its size. */
function masks(ids: string[], size = { height: 5, width: 7 }): Table {
	const text = (values: string[]) => vectorFromArray(values, new Utf8());
	const floats = (values: number[]) => vectorFromArray(values, new Float32());
	return new Table({
		id: text(ids),
		shape_type: text(ids.map(() => 'mask')),
		x: floats(ids.map((_, i) => i * 10)),
		y: floats(ids.map(() => 0)),
		width: floats(ids.map(() => 14)),
		height: floats(ids.map(() => 10)),
		polygon: vectorFromArray(
			ids.map(() => []),
			new List(new Field('item', new Float32(), true)),
		),
		status: text(ids.map(() => 'accepted')),
		label: text(ids.map(() => 'figure')),
		mask: text(ids.map(() => PAINTED)),
		mask_height: vectorFromArray(
			ids.map(() => size.height),
			new Int32(),
		),
		mask_width: vectorFromArray(
			ids.map(() => size.width),
			new Int32(),
		),
	});
}

/** A decoded picture standing in for the browser's. */
class Bitmap {
	width = 7;
	height = 5;
	closed = false;
	close(): void {
		this.closed = true;
	}
}

describe('a mask decoding while a reload renumbers its row', () => {
	const decodes: ((bitmap: Bitmap) => void)[] = [];
	const pictures: ImageData[] = [];
	let prerender: { prerender: () => void } | null = null;

	beforeEach(() => {
		// No worker: the decode runs here, against the bitmap held below.
		vi.stubGlobal('Worker', undefined);
		vi.stubGlobal('ImageBitmap', Bitmap);
		vi.stubGlobal(
			'ImageData',
			class {
				constructor(
					readonly data: Uint8ClampedArray,
					readonly width: number,
					readonly height: number,
				) {}
			},
		);
		vi.stubGlobal(
			'createImageBitmap',
			(picture: ImageData) =>
				new Promise<Bitmap>((resolve) => {
					pictures.push(picture);
					decodes.push(resolve);
				}),
		);
		vi.stubGlobal('requestAnimationFrame', () => 1);
		vi.stubGlobal('cancelAnimationFrame', () => undefined);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		decodes.length = 0;
		pictures.length = 0;
	});

	it('decodes it at the size its row states, gives it to its sprite at the row the shape moved to, and keeps it only while the size stays', async () => {
		const app = {
			stage: new Container(),
			render: () => undefined,
			renderer: {
				runners: {
					prerender: {
						add: (hook: { prerender: () => void }) => (prerender = hook),
						remove: () => undefined,
					},
				},
			},
		} as unknown as Application;
		const layer = new ArrowDataPlugin(app);
		layer.load(masks(['a', 'b']));
		layer.sync();
		expect(decodes).toHaveLength(2);
		// The picture is the mask's own 7 x 5 pixels, not its box's 14 x 10: its top row's last pixel in it, its first
		// not.
		const alpha = (row: number, col: number) => pictures[0]!.data[(row * 7 + col) * 4 + 3];
		expect([pictures[0]!.width, pictures[0]!.height, alpha(0, 6), alpha(0, 0)]).toEqual([
			7, 5, 255, 0,
		]);
		const sprites = () =>
			(app.stage.getChildByLabel('masks', true)?.children ?? []) as unknown as Sprite[];
		const [spriteA] = sprites();

		// A reload lands while both are decoding, with the rows in the other order.
		layer.load(masks(['b', 'a']));
		layer.sync();
		const bitmaps = [new Bitmap(), new Bitmap()];
		decodes[0]!(bitmaps[0]!);
		decodes[1]!(bitmaps[1]!);
		await Promise.resolve();
		await Promise.resolve();
		prerender!.prerender();

		expect(bitmaps[0]!.closed).toBe(false);
		expect(spriteA!.texture.source.resource).toBe(bitmaps[0]);
		expect(layer.getGeometry(1).x).toBe(spriteA!.position.x);

		// The same counts stated as another size are another mask: decoded again, not kept.
		layer.load(masks(['b', 'a'], { height: 7, width: 5 }));
		layer.sync();
		expect(decodes).toHaveLength(4);
	});
});
