import { describe, expect, it } from 'vitest';
import { MapCamera } from './map-camera.svelte.ts';

/** A camera on a canvas of 800 by 600 at (10, -4), 3 device pixels to a data unit. */
function looking(ratio: number, clamp = (scale: number) => scale): MapCamera {
	const camera = new MapCamera({
		canvas: () => null,
		size: () => ({ width: 800, height: 600 }),
		seen: () => true,
		clamp,
		fit: () => {},
	});
	camera.ratio = ratio;
	camera.jump({ x: 10, y: -4, scale: 3 });
	camera.fitScale = 3;
	return camera;
}
/** Where data (x, y) is drawn, CSS px from the canvas's top left. */
const drawn = (camera: MapCamera, x: number, y: number) => ({
	x: camera.left(x),
	y: camera.top(y),
});

describe('the camera of a flat map', () => {
	it('zooms by the wheel about the pointer, whose place stays under it, and no closer than its map lets it', () => {
		const camera = looking(1.5, (scale) => Math.min(6, scale));
		const pointer = { x: 120, y: 450 };
		const [x, y] = camera.dataAt(pointer.x, pointer.y);
		camera.wheel(-200, pointer);

		expect(camera.zoom.scale).toBeCloseTo(Math.exp(0.2), 6);
		expect(drawn(camera, x, y).x).toBeCloseTo(pointer.x, 6);
		expect(drawn(camera, x, y).y).toBeCloseTo(pointer.y, 6);

		expect(camera.zoom.end).toBeNull();
		camera.wheel(-5000, pointer);
		expect(camera.zoom.end).toBe('closest');
		expect(camera.zoom.scale).toBe(2);
		expect(drawn(camera, x, y).x).toBeCloseTo(pointer.x, 6);
	});

	it('is dragged as far as the pointer goes on any screen', () => {
		for (const ratio of [1, 1.25, 2]) {
			const camera = looking(ratio);
			const before = drawn(camera, 7, 2);
			camera.pan(30, -12);
			const after = drawn(camera, 7, 2);

			expect(after.x - before.x).toBeCloseTo(30, 6);
			expect(after.y - before.y).toBeCloseTo(-12, 6);
		}
	});

	it('shows the same at the same zoom once its window is on a screen of another scale', () => {
		const camera = looking(1);
		camera.wheel(-300, { x: 400, y: 300 });
		const [before, zoom] = [drawn(camera, 7, 2), camera.zoom.scale];
		camera.rescale(2);

		expect(drawn(camera, 7, 2)).toEqual(before);
		expect(camera.zoom.scale).toBe(zoom);
		expect(camera.scale).toBeCloseTo(6 * Math.exp(0.3), 6);
	});
});
