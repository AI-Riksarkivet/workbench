import { defineConfig } from '@playwright/test';
import suite from '../playwright.config.ts';
import readings from './playwright.config.ts';

// The readings of a video on the app's own decoder (`films.ts`, `make perf-readings`): the browser suite's films and
// its mock services (`playwright.config.ts`'s web servers, the app built with `vite build --mode e2e`, whose hooks the
// readings read), in the Chromium the canvases' readings run on the machine's GPU (`perf/playwright.config.ts`). A film
// outside git (a long one, the owner's) is named by its path. A recording, never a gate.
export default defineConfig({
	...suite,
	// The suite's paths are its own folder's: the app's root, one up from here.
	globalSetup: '../e2e/global-setup.ts',
	webServer: [suite.webServer ?? []].flat().map((server) => ({ ...server, cwd: '..' })),
	testDir: '.',
	testMatch: 'films.ts',
	projects: undefined,
	timeout: 600_000,
	workers: 1,
	fullyParallel: false,
	retries: 0,
	reporter: 'list',
	outputDir: '../test-results/films',
	use: { ...readings.use, baseURL: suite.use?.baseURL },
});
