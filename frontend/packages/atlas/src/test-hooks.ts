/**
 * What a browser suite asks of a map, installed by the page a suite drives and by no other: `__atlasStats`, what the last
 * frame drew ({@link MapDrawn}), so a test asserts the picture, points at a place in it and waits for it to stand still.
 */
import { listenForDrawn } from './drawn.ts';

export function installTestHooks(): void {
	listenForDrawn((drawn) => Object.assign(globalThis, { __atlasStats: drawn }));
}
