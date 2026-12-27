import { defineConfig } from '@playwright/test';
import base from './playwright.config.ts';

// The browser half of the data path's scale reading (`scale.ts`, `make scale-readings`), driven by
// `scripts/readings/scale_readings.py` against the stack it started: the same Chromium on the machine's GPU as the canvases'
// readings (`playwright.config.ts`), with the heap read exactly (`--enable-precise-memory-info`: without it Chromium
// rounds `performance.memory` to coarse steps). A recording, never a gate.
export default defineConfig({
	...base,
	testMatch: 'scale.ts',
	timeout: 600_000,
	outputDir: '../test-results/scale',
	use: {
		...base.use,
		launchOptions: {
			args: [...(base.use?.launchOptions?.args ?? []), '--enable-precise-memory-info'],
		},
	},
});
