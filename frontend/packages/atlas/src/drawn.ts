/** What a frame of a map drew, told to whoever listens: nobody, until a suite's hooks do (`test-hooks.ts`). */
import type { ThumbPlacement } from './atlas-thumbs.ts';
import type { Camera } from '@workbench/gpu/camera-ease';

export interface MapDrawn {
	pointsDrawn: number;
	thumbsDrawn: number;
	thumbsWanted: number;
	thumbsFailed: number;
	/** Where the pictures drawn are placed, and how many of them away from their cell's centre. */
	thumbPlacement: ThumbPlacement;
	thumbsOffCentre: number;
	camera: Camera;
	/** The names drawn, whether the density was, and how large a point is, CSS px. */
	names: string[];
	density: boolean;
	pointSize: number;
	/** Where the active and the hovered point's rings are drawn, CSS px from the canvas's top left. */
	marker: [number, number] | null;
	hovered: [number, number] | null;
	/** Where the listed neighbours' rings are, nearest first, and how many spokes join them to their item. */
	near: [number, number][];
	spokes: number;
	/** Whether nothing is on its way as it is asked: the camera, a frame, or the canvas to the size of its place. */
	readonly still: boolean;
}

let heard: ((drawn: MapDrawn) => void) | null = null;

export function listenForDrawn(listener: (drawn: MapDrawn) => void): void {
	heard = listener;
}

/** A frame was drawn; what it drew is made only for a listener. */
export function tellDrawn(drawn: () => MapDrawn): void {
	heard?.(drawn());
}
