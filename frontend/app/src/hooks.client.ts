import type { ClientInit } from '@sveltejs/kit/hooks';
import {
	ADAPTER_WAIT_MS,
	answerWithin,
	missingAtOnce,
	showUnsupported,
} from '#lib/browser-support.ts';
import { gpuUnsupportedReason } from '#lib/gpu/gpu-support.ts';
import { startPerf } from '#lib/gpu/perf.ts';

/**
 * Before the first component renders: a browser that cannot run the app is shown the page that says so, and the app
 * never starts (ADR 0018). The GPU adapter is asked once, through the probe every canvas reads, so the app and its
 * canvases agree; an answer later than `ADAPTER_WAIT_MS` lets the app start, and the canvases refuse plainly if no
 * adapter comes. The performance readout's switch is read from the address the app started at (`#lib/gpu/perf.ts`).
 *
 * `__workbenchShaders` builds every render pipeline the app has and compiles every shader in its registry on the app's
 * device (`#lib/gpu/core/programs.ts`), for the browser suite's shader test; its module is loaded only when it is called.
 */
export const init: ClientInit = async () => {
	Object.assign(globalThis, {
		__workbenchShaders: () =>
			import('#lib/gpu/core/programs.ts').then((programs) => programs.checkShaders()),
	});
	startPerf(new URL(location.href));
	const reason = missingAtOnce() ?? (await answerWithin(gpuUnsupportedReason(), ADAPTER_WAIT_MS));
	if (reason === null) return;
	showUnsupported(reason);
	await new Promise<never>(() => {});
};
