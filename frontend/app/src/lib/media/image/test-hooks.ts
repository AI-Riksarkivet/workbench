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
 * - `__workbenchMaskBytes`, set before the app starts: the memory the mask atlas's pages may hold before one is
 *   released for another, lowered so the suite can pass it with a few masks (`#lib/gpu/labels/masks.ts`).
 * - `__workbenchHoldFolds(hold)`: hold the work the label layers leave to an idle moment (`true`): the fold of edited
 *   shapes back into their place among the others, so an edited shape is read drawn above them, and the choice of the
 *   name chips; then let it run (`false`) (`#lib/gpu/labels/idle-fold.ts`).
 * - `__workbenchRunIdle()`: run every piece of that work waiting now, rather than wait for an idle moment the suite
 *   cannot see, answering how many ran: a test reads what an edit cost with what the view's change left to do done.
 * - `__workbenchRowsRead()`: how many rows of label tables the canvas has read to bring what it shows up to date since
 *   the app started, the annotation layers and the panels' rows alike (`#lib/rows-read.ts`), so a test
 *   holds an edit to the rows it changed.
 * - `__workbenchRowsListed()`: how many times the labeling canvas has built its panels' list of rows since the app
 *   started (`#lib/rows-read.ts`), so a test holds an action over thousands of shapes to a list built once.
 */
import { holdFolds, runIdleNow } from '#lib/gpu/labels/idle-fold.ts';
import { lowerMaskBudget } from '#lib/gpu/labels/masks.ts';
import { probeRowsListed, probeRowsRead } from '#lib/rows-read.ts';
import type { ImageView } from './ImageView.ts';
import { lowerPictureBound } from './picture.ts';

const open = new Set<ImageView>();

/** Hand a stage to the hooks; what is returned takes it back. */
export function track(stage: ImageView): () => void {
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
			stage.picture.draw();
		}
	}
	return open.size;
}

export function installTestHooks(): void {
	let rowsRead = 0;
	probeRowsRead((rows) => {
		rowsRead += rows;
	});
	let rowsListed = 0;
	probeRowsListed(() => {
		rowsListed += 1;
	});
	Object.assign(globalThis, {
		__workbenchStageView: setStageView,
		__workbenchHoldFolds: holdFolds,
		__workbenchRunIdle: runIdleNow,
		__workbenchRowsRead: () => rowsRead,
		__workbenchRowsListed: () => rowsListed,
	});
	const bound = (globalThis as { __workbenchPictureBytes?: unknown }).__workbenchPictureBytes;
	if (typeof bound === 'number') lowerPictureBound(bound);
	const maskBytes = (globalThis as { __workbenchMaskBytes?: unknown }).__workbenchMaskBytes;
	if (typeof maskBytes === 'number') lowerMaskBudget(maskBytes);
}
