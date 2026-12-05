import { chromium } from '@playwright/test';
// #76's method (rd76/measure.js): tv2~, the Documents Table view and a 50-hit search, 5 runs, each from a cleared cache,
// first paint by a MutationObserver, answer bytes from the resource timings; plus the store's chip (perf=1).
const BASE = process.env.BASE ?? 'http://127.0.0.1:8920';
const RUNS = 5;
const browser = await chromium.launch({
	args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.addInitScript(() => {
	(window as any).__first = {};
	const mark = () => {
		const t = performance.now();
		const w = window as any;
		if (document.querySelector('table[aria-label="Documents"] tbody tr') && !w.__first.table) w.__first.table = t;
		const hits = document.querySelectorAll('[aria-label="Search results"] li');
		if (hits.length >= 50 && !w.__first.hits50) w.__first.hits50 = t;
	};
	new MutationObserver(mark).observe(document, { childList: true, subtree: true });
});
await page.route('**/api/search/api/search?**', (route) =>
	route.continue({ url: route.request().url().replace(/([?&])n=\d+(&|$)/, '$1n=50$2') }),
);
const cdp = await page.context().newCDPSession(page);
const sizes = (needle: string) =>
	page.evaluate(
		(n) =>
			performance
				.getEntriesByType('resource')
				.filter((r) => r.name.includes(n))
				.map((r: any) => ({ url: r.name.replace(location.origin, ''), transfer: r.transferSize, body: r.encodedBodySize, start: Math.round(r.startTime), end: Math.round(r.responseEnd) })),
		needle,
	);
const store = async () => {
	const chip = page.getByTestId('store-readout');
	return (await chip.count()) ? chip.evaluate((el) => el.textContent?.replace(/\s+/g, ' ').trim()) : null;
};
const out: any = { table: [], search: [] };
for (let i = 0; i < RUNS; i++) {
	await cdp.send('Network.clearBrowserCache');
	await page.goto(`${BASE}/datasets/tv2~?perf=1&panel=results`);
	await page.getByLabel('Table', { exact: true }).click({ timeout: 60000 });
	await page.waitForFunction(() => (window as any).__first.table, null, { timeout: 60000 });
	const paint = Math.round(await page.evaluate(() => (window as any).__first.table));
	await page.waitForTimeout(1500);
	out.table.push({ paint, answers: await sizes('/api/documents'), store: await store() });
	await cdp.send('Network.clearBrowserCache');
	await page.goto(`${BASE}/datasets/tv2~?perf=1&panel=results&q=arbetsmarknaden`);
	await page.waitForFunction(() => (window as any).__first.hits50, null, { timeout: 60000 });
	const paint50 = Math.round(await page.evaluate(() => (window as any).__first.hits50));
	await page.waitForTimeout(1500);
	out.search.push({ paint50, answers: await sizes('/api/search?'), store: await store() });
}
console.log(JSON.stringify(out));
await browser.close();
