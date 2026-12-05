import { Field, Float32, List, Table, Utf8, vectorFromArray } from 'apache-arrow';
import { Container, type Application, type Sprite } from 'pixi.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArrowDataPlugin } from './ArrowDataPlugin.ts';

// The annotation layer on a stage with no renderer: what is checked is which sprite a decoded mask's picture reaches,
// not what is drawn. The browser's decoder is held, so a picture arrives when the test says.

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function masks(ids: string[]): Table {
	const text = (values: string[]) => vectorFromArray(values, new Utf8());
	const floats = (values: number[]) => vectorFromArray(values, new Float32());
	return new Table({
		id: text(ids),
		shape_type: text(ids.map(() => 'mask')),
		x: floats(ids.map((_, i) => i * 10)),
		y: floats(ids.map(() => 0)),
		width: floats(ids.map(() => 8)),
		height: floats(ids.map(() => 8)),
		polygon: vectorFromArray(
			ids.map(() => []),
			new List(new Field('item', new Float32(), true)),
		),
		status: text(ids.map(() => 'accepted')),
		label: text(ids.map(() => 'figure')),
		mask: text(ids.map(() => PNG)),
	});
}

/** A decoded picture standing in for the browser's. */
class Bitmap {
	width = 8;
	height = 8;
	closed = false;
	close(): void {
		this.closed = true;
	}
}

describe('a mask decoding while a reload renumbers its row', () => {
	const decodes: ((bitmap: Bitmap) => void)[] = [];
	let prerender: { prerender: () => void } | null = null;

	beforeEach(() => {
		vi.stubGlobal('ImageBitmap', Bitmap);
		vi.stubGlobal(
			'createImageBitmap',
			() => new Promise<Bitmap>((resolve) => decodes.push(resolve)),
		);
		vi.stubGlobal('requestAnimationFrame', () => 1);
		vi.stubGlobal('cancelAnimationFrame', () => undefined);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		decodes.length = 0;
	});

	it('gives its picture to its sprite at the row the shape moved to', async () => {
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
		const sprites = () =>
			(app.stage.getChildByLabel('masks', true)?.children ?? []) as unknown as Sprite[];
		const [spriteA] = sprites();

		// A reload lands while both are decoding, with the rows in the other order.
		layer.load(masks(['b', 'a']));
		layer.sync();
		const pictures = [new Bitmap(), new Bitmap()];
		decodes[0]!(pictures[0]!);
		decodes[1]!(pictures[1]!);
		await Promise.resolve();
		await Promise.resolve();
		prerender!.prerender();

		expect(pictures[0]!.closed).toBe(false);
		expect(spriteA!.texture.source.resource).toBe(pictures[0]);
		expect(layer.getGeometry(1).x).toBe(spriteA!.position.x);
	});
});
