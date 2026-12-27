import { defineConfig } from '@playwright/test';

// The gestures that take the canvases' performance readings (`gestures.ts`, `make perf-readings`), driven by
// Playwright against a stack that is already running: `PERF_BASE`, by default the local stack's edge (`make local`),
// with the stress items `scripts/readings/stress_items.py` makes. Nothing here is a test: a reading depends on the hardware,
// so it is recorded, never gated on.
//
// Chromium is given the machine's own GPU: ANGLE on Vulkan with the blocklist off, with which Playwright's headless
// shell reaches a hardware adapter on Linux with no display (measured 2026-12-05 on an NVIDIA GB10: vendor `nvidia`,
// `isFallbackAdapter` false; the full Chromium in its new headless mode, `channel: 'chromium'`, found no adapter
// there). Each reading names its adapter, so one taken on a software adapter says so. `PERF_HEADED=1` runs it in a
// window on the machine's display, where the intervals between animation frames follow its refresh.
const BASE = process.env.PERF_BASE ?? 'http://127.0.0.1:8700';

export default defineConfig({
	testDir: '.',
	testMatch: 'gestures.ts',
	timeout: 300_000,
	workers: 1,
	fullyParallel: false,
	retries: 0,
	reporter: 'list',
	outputDir: '../test-results/perf',
	use: {
		baseURL: BASE,
		// The sidebar as icons on a dataset's page (`#lib/shell/sidebar-memory.ts`, sign-in off): a canvas there keeps the
		// size the baselines were taken at.
		storageState: {
			cookies: [],
			origins: [
				{
					origin: BASE,
					localStorage: [{ name: 'workbench-rail:local:dock', value: 'collapsed' }],
				},
			],
		},
		headless: process.env.PERF_HEADED !== '1',
		viewport: { width: 1600, height: 1000 },
		deviceScaleFactor: 1,
		launchOptions: {
			args: [
				'--enable-unsafe-webgpu',
				'--enable-features=Vulkan,VulkanFromANGLE',
				'--use-angle=vulkan',
				'--ignore-gpu-blocklist',
				'--enable-gpu',
			],
		},
	},
});
