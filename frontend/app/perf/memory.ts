import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';

/** What a page holds, in MB (10⁶ bytes); null where this machine does not say. */
export interface Memory {
	/** Its JavaScript heap and the buffers beside it (the label table's bytes), the garbage collected first. */
	heap: number;
	buffers: number | null;
	/** Its renderer process, and the most that process has held since it started: the picture's decode is there. */
	renderer: number | null;
	rendererPeak: number | null;
	/** The browser's GPU process, where its textures and buffers are: what the system counts of it, and the driver. */
	gpuProcess: number | null;
	gpuDriver: number | null;
}

const MB = 1e6;

/** One figure of a process's own account (`/proc/<pid>/status`, in KiB). */
function processMB(pid: number, name: 'VmRSS' | 'VmHWM'): number | null {
	try {
		const kib = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(
			readFileSync(`/proc/${pid}/status`, 'utf8'),
		)?.[1];
		return kib === undefined ? null : Math.round((Number(kib) * 1024) / MB);
	} catch {
		return null;
	}
}

/** What NVIDIA's driver says the process `pid` holds of the GPU's memory. */
function driverMB(pid: number): number | null {
	try {
		const listed = execFileSync('nvidia-smi', { encoding: 'utf8' });
		const mib = new RegExp(`\\s${pid}\\s.*?(\\d+)MiB`).exec(listed)?.[1];
		return mib === undefined ? null : Math.round((Number(mib) * 2 ** 20) / MB);
	} catch {
		return null;
	}
}

/** What the page holds now. */
export async function memoryHeld(page: Page): Promise<Memory> {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('HeapProfiler.collectGarbage');
	const heap: { usedSize: number; backingStorageSize?: number } =
		await cdp.send('Runtime.getHeapUsage');
	await cdp.detach();
	const browser = page.context().browser();
	if (browser === null) throw new Error('the page has no browser to ask for its processes');
	const root = await browser.newBrowserCDPSession();
	const { processInfo } = await root.send('SystemInfo.getProcessInfo');
	await root.detach();
	const pids = (type: string): number[] =>
		processInfo.filter((one) => one.type === type).map((one) => one.id);
	// The page's renderer is the largest: Chromium keeps an empty one ready beside it.
	const renderer = pids('renderer').toSorted(
		(a, b) => (processMB(b, 'VmRSS') ?? 0) - (processMB(a, 'VmRSS') ?? 0),
	)[0];
	const gpu = pids('GPU')[0];
	return {
		heap: Math.round(heap.usedSize / MB),
		buffers:
			heap.backingStorageSize === undefined ? null : Math.round(heap.backingStorageSize / MB),
		renderer: renderer === undefined ? null : processMB(renderer, 'VmRSS'),
		rendererPeak: renderer === undefined ? null : processMB(renderer, 'VmHWM'),
		gpuProcess: gpu === undefined ? null : processMB(gpu, 'VmRSS'),
		gpuDriver: gpu === undefined ? null : driverMB(gpu),
	};
}
