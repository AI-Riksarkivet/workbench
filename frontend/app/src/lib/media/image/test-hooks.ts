/**
 * What the browser suite asks of the image stage, in a build for the suite or for development only: `hooks.client.ts`
 * installs the hooks, and `ImageStage.svelte` hands each stage over (`track`) under the same build constant, so a
 * production build carries none of it.
 *
 * - `__workbenchStageView({ zoom, panX, panY, turn })`: every open stage set to that view and drawn: image pixels per
 *   CSS pixel, and where the picture's origin is on the canvas in CSS pixels. `turn` (radians, clockwise on screen
 *   about that origin) turns the picture's own drawing alone, for the test that its filter is chosen from both screen
 *   directions; the labels and the tools are not turned, and no control turns a view.
 * - `__workbenchPictureBytes`, set before the app starts: the stage's memory bound for one picture, lowered so the
 *   suite's software adapter, whose 8192 a side is reached long before 1 GiB, can exceed it (`picture.ts`).
 */
import type { ImagePlugin } from './ImagePlugin.ts';
import { lowerPictureBound } from './picture.ts';

const open = new Set<ImagePlugin>();

/** Hand a stage to the hooks; what is returned takes it back. */
export function track(stage: ImagePlugin): () => void {
	open.add(stage);
	return () => open.delete(stage);
}

interface StageView {
	zoom: number;
	panX: number;
	panY: number;
	turn?: number;
}

function setStageView({ zoom, panX, panY, turn = 0 }: StageView): number {
	for (const stage of open) {
		stage.viewMoved = true;
		stage.zoom = zoom;
		stage.panX = panX;
		stage.panY = panY;
		stage.redraw();
		if (turn !== 0) {
			const cos = Math.cos(turn) * zoom;
			const sin = Math.sin(turn) * zoom;
			stage.picture.setView(
				[cos, sin],
				[-sin, cos],
				[panX, panY],
				[stage.imageWidth, stage.imageHeight],
			);
			stage.picture.draw(false);
		}
	}
	return open.size;
}

export function installTestHooks(): void {
	Object.assign(globalThis, { __workbenchStageView: setStageView });
	const bound = (globalThis as { __workbenchPictureBytes?: unknown }).__workbenchPictureBytes;
	if (typeof bound === 'number') lowerPictureBound(bound);
}
