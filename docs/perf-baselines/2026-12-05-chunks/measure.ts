import { chromium } from '@playwright/test';
// #78's method (Chromium SwiftShader at 1600 × 1000, perf=1, RUNS runs each from a cleared cache, paint by a
// MutationObserver, answer bytes from the resource timings), on tv2~: the atlas's first points and all its points, and
// the longest recording's open (0dc233ed27a7eebe, 664 parts, 5.2 h) from a search hit, to the last of its rows' answers.
// The open is timed from the click the page received (a capture listener): Playwright's click first waits for the hit to
// be stable, which takes as long as the page's first WebGPU frame, and that wait is reported apart as `settle`. Each
// atlas run also lists its animation frames (start, duration) up to its last paint. WARM=1 also takes one more run of
// each without clearing the cache: what a second view asks.
const BASE = process.env.BASE ?? 'http://127.0.0.1:8930';
const RUNS = Number(process.env.RUNS ?? 5);
const browser = await chromium.launch({
	args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.addInitScript(() => {
	const w = window as any;
	w.__first = {};
	w.__frames = [];
	document.addEventListener('click', () => (w.__clickAt = performance.now()), { capture: true });
	const raf = window.requestAnimationFrame.bind(window);
	window.requestAnimationFrame = (cb) => raf((t) => { const a = performance.now(); cb(t); w.__frames.push([Math.round(a), Math.round(performance.now() - a)]); });
	const mark = () => {
		const t = performance.now();
		for (const el of document.querySelectorAll('span')) {
			const m = /^\s*(?:([\d,]+) of )?([\d,]+) pts\s*$/.exec(el.textContent ?? '');
			if (!m) continue;
			const arrived = Number((m[1] ?? m[2]!).replace(/,/g, ''));
			if (arrived > 0 && !w.__first.points) w.__first.points = t;
			if (!m[1] && arrived > 0 && !w.__first.all) w.__first.all = t;
		}
	};
	new MutationObserver(mark).observe(document, { childList: true, subtree: true, characterData: true });
});
const cdp = await page.context().newCDPSession(page);
const sizes = (needle: string) =>
	page.evaluate(
		(n) =>
			performance
				.getEntriesByType('resource')
				.filter((r) => r.name.includes(n))
				.map((r: any) => ({ url: r.name.replace(location.origin, '').slice(0, 90), transfer: r.transferSize, body: r.encodedBodySize, start: Math.round(r.startTime), end: Math.round(r.responseEnd) })),
		needle,
	);
const store = async () => {
	const chip = page.getByTestId('store-readout');
	return (await chip.count()) ? chip.evaluate((el) => el.textContent?.replace(/\s+/g, ' ').trim()) : null;
};
const out: any = { atlas: [], recording: [] };
const runs = RUNS + (process.env.WARM ? 1 : 0);
for (let i = 0; i < runs; i++) {
	const warm = i >= RUNS;
	if (!warm) await cdp.send('Network.clearBrowserCache');
	await page.goto(`${BASE}/datasets/tv2~?perf=1&max=atlas`);
	await page.waitForFunction(() => (window as any).__first.all, null, { timeout: 120000 });
	const first = await page.evaluate(() => (window as any).__first);
	await page.waitForTimeout(1500);
	out.atlas.push({ warm, points: Math.round(first.points), all: Math.round(first.all), answers: await sizes('/api/atlas/points'), store: await store(), frames: await page.evaluate(() => (window as any).__frames.filter((f: number[]) => f[0] < (window as any).__first.all + 50)) });

	if (!warm) await cdp.send('Network.clearBrowserCache');
	await page.goto(`${BASE}/datasets/tv2~?perf=1&panel=results&q=invandrartidningar`);
	const hit = page.locator('[aria-label="Search results"] li').first();
	await hit.waitFor({ timeout: 120000 });
	await page.waitForTimeout(500);
	const clicked = await page.evaluate(() => performance.now());
	await hit.click();
	const real = await page.evaluate(() => (window as any).__clickAt as number);
	await page.waitForFunction(() => performance.getEntriesByType('resource').some((r) => r.name.includes('/api/doc-chunks/')), null, { timeout: 120000 });
	await page.waitForTimeout(4000);
	const answers = await sizes('/api/doc-chunks/');
	out.recording.push({ warm, clicked: Math.round(clicked), settle: Math.round(real - clicked), open: Math.max(...answers.map((a: any) => a.end)) - Math.round(real), read: Math.max(...answers.map((a: any) => a.end)) - Math.min(...answers.map((a: any) => a.start)), doc: /doc-chunks\/([^/?]+)/.exec(answers[0]?.url ?? '')?.[1], answers: answers.slice(0, 4), count: answers.length, bytes: answers.reduce((n: number, a: any) => n + a.body, 0), transfer: answers.reduce((n: number, a: any) => n + a.transfer, 0), store: await store() });
}
console.log(JSON.stringify(out));
await browser.close();
