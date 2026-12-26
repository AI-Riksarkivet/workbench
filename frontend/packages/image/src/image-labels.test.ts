/** The labels over a picture as an app hands them over: the stage under them is a plain element and a list of layers, the
 *  layers, what a pick finds in them and the pointer's listeners the package's own. */
import { tableFromArrays, type Table } from 'apache-arrow';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ImageLabels, type LabelSet } from './image-labels.svelte.ts';
import { AnnotationLayer } from './labels/AnnotationLayer.ts';
import type { ImageStageContext } from './stage/ImageStage.svelte';

const WHOLE = { x: 0, y: 0, width: 100, height: 100 };

class Surface extends EventTarget {
	style = { cursor: '' };
	getBoundingClientRect = () => ({ left: 0, top: 0 });

	#tell(type: string, x: number, y: number): void {
		this.dispatchEvent(
			Object.assign(new Event(type), { clientX: x, clientY: y, button: 0, buttons: 0 }),
		);
	}
	point = (x: number, y: number): void => this.#tell('pointermove', x, y);
	press(x: number, y: number): void {
		this.#tell('pointerdown', x, y);
		this.#tell('pointerup', x, y);
	}
}

function stageOf(): { stage: ImageStageContext; surface: Surface; layers: Set<unknown> } {
	const surface = new Surface();
	const layers = new Set<unknown>();
	const image = {
		zoom: 1,
		scale: 1,
		panX: 0,
		panY: 0,
		pointerTarget: surface,
		getViewportBounds: () => WHOLE,
	};
	const picture = {
		addLayer: (layer: unknown) => {
			layers.add(layer);
			return () => layers.delete(layer);
		},
		requestDraw: () => {},
		draw: () => {},
	};
	return {
		stage: { image, picture, meter: null } as unknown as ImageStageContext,
		surface,
		layers,
	};
}

/** Boxes of 20 a side, their top left at `at`. */
const boxes = (...at: [number, number][]): Table =>
	tableFromArrays({
		label: at.map(() => 'Boat'),
		shape_type: at.map(() => 'bbox'),
		x: Float32Array.from(at, ([x]) => x),
		y: Float32Array.from(at, ([, y]) => y),
		width: Float32Array.from(at, () => 20),
		height: Float32Array.from(at, () => 20),
	});
const colours = new Map([['Boat', '#e11d48']]);
const setOf = (table: Table, more: Partial<LabelSet> = {}): LabelSet => ({
	key: 'labels',
	table,
	colours,
	...more,
});

beforeEach(() => {
	vi.stubGlobal('document', { fonts: { ready: Promise.resolve() } });
	// The names on the picture are chosen when the page is idle, which it never is here.
	vi.stubGlobal('requestIdleCallback', () => 0);
	vi.stubGlobal('cancelIdleCallback', () => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

test('two pictures that change places have each the other labels, whichever lets go first', () => {
	const [left, right] = [stageOf(), stageOf()];
	const [a, b] = [new ImageLabels(), new ImageLabels()];
	a.draw([setOf(boxes([10, 10]))]);
	b.draw([setOf(boxes([60, 60]))]);
	const picked: string[] = [];
	a.onpick = (label) => picked.push(`a ${label?.row}`);
	b.onpick = (label) => picked.push(`b ${label?.row}`);
	const aAway = a.attach(left.stage);
	const bAway = b.attach(right.stage);

	aAway();
	b.attach(left.stage);
	bAway();
	a.attach(right.stage);

	left.surface.press(70, 70);
	right.surface.press(20, 20);
	expect(picked).toEqual(['b 0', 'a 0']);
	left.surface.press(20, 20);
	expect(picked.slice(2)).toEqual(['b undefined']);
	expect([left.layers.size, right.layers.size]).toEqual([1, 1]);
});

test('labels handed again with the same table and other frames for its rows follow them', () => {
	const { stage, surface } = stageOf();
	const labels = new ImageLabels();
	const table = boxes([10, 10], [60, 60]);
	labels.draw([setOf(table, { pinned: new Map([[0, 5]]) })]);
	labels.attach(stage);
	labels.show(() => 5);
	surface.point(20, 20);
	expect(labels.pointed?.row).toBe(0);

	labels.draw([setOf(table, { pinned: new Map([[0, 6]]) })]);
	surface.point(20, 20);
	expect(labels.pointed).toBeNull();

	const box = { x: 40, y: 10, width: 20, height: 20, outside: false };
	const tracks = [{ group: 'one', keyframes: [{ index: 1, t: 5, ...box }] }];
	labels.draw([setOf(table, { tracks })]);
	surface.point(50, 20);
	expect(labels.pointed?.row).toBe(1);
});

test('labels handed again with the same table and other lines between its shapes draw those, and the same lines once', () => {
	// A line is only drawn, never pointed at, so what the layer is handed is what there is to see of it without a GPU.
	const drawn = vi.spyOn(AnnotationLayer.prototype, 'setLinks');
	const labels = new ImageLabels();
	const table = boxes([10, 10], [60, 60]);
	labels.draw([setOf(table)]);
	labels.attach(stageOf().stage);
	const links = [{ from: 0, to: 1 }];
	labels.draw([setOf(table, { links })]);
	expect(drawn).toHaveBeenLastCalledWith(links);
	const times = drawn.mock.calls.length;
	labels.draw([setOf(table, { links })]);
	expect(drawn).toHaveBeenCalledTimes(times);
	labels.draw([setOf(table)]);
	expect(drawn).toHaveBeenLastCalledWith([]);
});
