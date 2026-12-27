import type { ClientInit, HandleClientError } from '@sveltejs/kit/hooks';
import { updated } from '$app/state';
import { askReleased, NotLoaded } from '#lib/again.ts';
import {
	ADAPTER_WAIT_MS,
	answerWithin,
	missingAtOnce,
	showUnsupported,
} from '#lib/browser-support.ts';
import { acquireGpu } from '@workbench/gpu/host';
import { gpuUnsupportedReason } from '@workbench/gpu/gpu-support';
import { startPerf } from '@workbench/gpu/perf';
import { storeReadings } from '#lib/store-readings.ts';

/**
 * Before the first component renders: a browser that cannot run the app is shown the page that says so, and the app
 * never starts (ADR 0018). The GPU adapter is asked for through the one probe every canvas reads, so the app and its
 * canvases agree; an answer later than `ADAPTER_WAIT_MS` lets the app start, and the canvases refuse plainly if no
 * adapter comes. The performance readout's switch is read from the address the app started at (`@workbench/gpu/perf`).
 *
 * The app's device, which every canvas draws on (`@workbench/gpu/host`), is asked for as the app starts, not by the
 * first canvas: making it holds the GPU process, and every frame the page renders meanwhile waits on it. Measured on
 * the scale reading's machine (`make scale-readings`, an NVIDIA GB10): `requestDevice` held the GPU process 170 ms,
 * and asked by the atlas's canvas it held the frame that drew the first points 191 ms.
 *
 * The browser suite's hooks into the GPU layer (`@workbench/gpu/test-hooks`), the atlas
 * (`@workbench/atlas/test-hooks`), the graph (`@workbench/graph/test-hooks`), the image stage
 * (`@workbench/image/test-hooks`), a film's decoder (`@workbench/timeline/test-hooks`), an editor's autosave
 * (`#lib/autosave-hooks.ts`) and the canvas's list of rows (`#lib/rows-listed.ts`) are installed only in a build for the
 * suite (`vite build --mode e2e`, its `test:e2e`) or for development: the condition is the build's own constant, so a
 * production build leaves the branch and the module it imports out.
 */
export const init: ClientInit = async () => {
	askReleased(updated.check);
	if (import.meta.env.DEV || import.meta.env.MODE === 'e2e') {
		const { programs, shaderFiles } = await import('#lib/programs.ts');
		(await import('@workbench/gpu/test-hooks')).installTestHooks(programs, shaderFiles);
		(await import('@workbench/atlas/test-hooks')).installTestHooks();
		(await import('@workbench/graph/test-hooks')).installTestHooks();
		(await import('@workbench/image/test-hooks')).installTestHooks();
		(await import('@workbench/timeline/test-hooks')).installTestHooks();
		(await import('#lib/autosave-hooks.ts')).installTestHooks();
		(await import('#lib/rows-listed.ts')).installTestHooks();
	}
	startPerf(new URL(location.href), { key: 'workbench.perf', more: storeReadings });
	const reason = missingAtOnce() ?? (await answerWithin(gpuUnsupportedReason(), ADAPTER_WAIT_MS));
	if (reason === null) {
		void acquireGpu();
		return;
	}
	showUnsupported(reason);
	await new Promise<never>(() => {});
};

/** A page whose own files did not come is said to be that, with a way to try again (`+error.svelte`); any other error is
 *  SvelteKit's to word. */
export const handleError: HandleClientError = ({ kind, error }) => {
	if (kind !== 'unknown') return;
	// The browser's own console names the file already.
	if (error instanceof NotLoaded)
		return {
			title: 'This page could not be loaded',
			message: 'Some of its files did not arrive. The network may have been away for a moment.',
			unloaded: true,
		};
	console.error(error);
};
