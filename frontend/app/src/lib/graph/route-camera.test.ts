import { describe, expect, it } from 'vitest';
import { cameraOnRoute, type RouteView } from './route-camera.ts';

/** A canvas of 400 by 600, a device pixel to a CSS one, with the legend and the zoom controls along its foot, 50 px
 *  high. */
const view: RouteView = {
	width: 400,
	height: 600,
	ratio: 1,
	furthest: 0.1,
	overlays: [
		{ left: 8, top: 542, width: 180, height: 50 },
		{ left: 280, top: 542, width: 112, height: 50 },
	],
};
const node = (x: number, y: number, wide = 80) => ({
	x,
	y,
	radius: 10,
	name: { width: wide, height: 16 },
});
/** One data unit a pixel, the data's (200, 300) at the canvas's middle: a node's place is its pixels. */
const camera = { x: 200, y: 300, scale: 1 };

describe('the camera a path followed is seen by', () => {
	it('stays where every node and its name is in view, clear of what lies over the canvas', () => {
		expect(cameraOnRoute(camera, [node(100, 100), node(300, 500)], view)).toBeNull();
	});

	it('moves no further than brings a name the edge cuts into view, at the same zoom', () => {
		// The name reaches 40 px either side of a node 10 px from the edge, and 8 are kept beside it.
		expect(cameraOnRoute(camera, [node(10, 300), node(200, 300)], view)).toEqual({
			x: 162,
			y: 300,
			scale: 1,
		});
	});

	it('lifts a node that stands behind the legend or the zoom controls above them', () => {
		const to = cameraOnRoute(camera, [node(100, 100), node(100, 560)], view)!;

		// The name's foot, 10 + 2 + 16 under its node, ends 8 px over the overlays' top.
		expect(560 - to.y + 300 + 28).toBe(534);
		expect(to.scale).toBe(1);
	});

	it('leaves alone a node between the overlays, which neither covers', () => {
		expect(cameraOnRoute(camera, [node(234, 555, 60)], view)).toBeNull();
	});

	it('zooms out only as far as the whole path and its names need', () => {
		const to = cameraOnRoute(camera, [node(-200, 300), node(600, 300)], view)!;

		// 800 units apart in the 384 px between the margins, less half a name at either end.
		expect(to.scale).toBeCloseTo((384 - 80) / 800);
		expect(to.x).toBeCloseTo(200);
	});

	it('keeps the zoom it may go out to where the names are wider than the canvas, the path in its middle', () => {
		const to = cameraOnRoute(camera, [node(-200, 300, 500), node(600, 300, 500)], view);

		expect(to).toEqual({ x: 200, y: 300, scale: 0.1 });
	});

	it('answers in the device pixels the camera is given in', () => {
		const at = (ratio: number) =>
			cameraOnRoute({ ...camera, scale: ratio }, [node(10, 300), node(200, 300)], {
				...view,
				ratio,
			});

		expect(at(2)).toEqual({ x: 162, y: 300, scale: 2 });
	});
});
