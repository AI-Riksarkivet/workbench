import type { Page } from '@playwright/test';

/** What the last frame of the graph's canvas drew (`#lib/gpu/core/test-hooks.ts`). */
export type GraphDrawn = {
	nodes: number;
	edges: number;
	arrows: number;
	icons: number;
	names: string[];
	boxes: [number, number, number, number][];
	relations: string[];
	dimmed: number;
	lit: number;
	zoom: number;
	/** Whether nothing is on its way: the camera, a node, a frame, or the canvas to the size of its place. */
	still: boolean;
	places: [number, number][];
};
export const graphDrawn = (page: Page): Promise<GraphDrawn | null> =>
	page.evaluate(
		// Installed as the app starts: the page may still be on its way through sign-in.
		() =>
			(window as unknown as { __workbenchGraph?: () => GraphDrawn | null }).__workbenchGraph?.() ??
			null,
	);
