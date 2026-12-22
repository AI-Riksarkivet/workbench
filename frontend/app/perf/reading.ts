import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { test } from '@playwright/test';

// Where a case's reading is written, and what every one of them says of itself: the commit, the browser's window and the
// host's load.

const ROOT = join(import.meta.dirname, '..', '..', '..');
const git = (...args: string[]): string =>
	execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim();
/** The commit the app was built from: this checkout's, or the one `PERF_COMMIT` names, for a build of another commit
 *  served at `PERF_BASE` and read by this checkout's cases. */
const NAMED = process.env.PERF_COMMIT;
const COMMIT = NAMED ?? git('rev-parse', '--short=8', 'HEAD');
const DIRTY = NAMED === undefined && git('status', '--porcelain', '--', 'frontend') !== '';

/** The folder of this commit's readings. */
export const OUT = join(
	process.env.PERF_OUT ?? join(ROOT, 'perf-readings'),
	COMMIT + (DIRTY ? '-dirty' : ''),
);

/** What NVIDIA's driver says of the GPU: its performance state, clock and use. An idle one runs at a tenth of its clock,
 *  and one another process uses is slower, so a GPU time means little without this; null where there is no such driver. */
function gpuState(): string | null {
	try {
		const query = '--query-gpu=pstate,clocks.sm,utilization.gpu';
		return execFileSync('nvidia-smi', [query, '--format=csv,noheader'], {
			encoding: 'utf8',
		}).trim();
	} catch {
		return null;
	}
}
const host = () => ({ oneMinuteLoad: loadavg()[0] ?? 0, gpu: gpuState() });
let began = host();

/** A case begins: the host's state is noted, since a reading taken on a busy one says little of the app. */
export function caseBegan(): void {
	began = host();
}

/** Write a case's reading as `<name>.json` in `folder`: `what` it did, then `body`. */
export function write(
	name: string,
	what: string,
	body: Record<string, unknown>,
	folder: string = OUT,
): void {
	const { use } = test.info().project;
	mkdirSync(folder, { recursive: true });
	const reading = {
		case: name,
		what,
		commit: COMMIT,
		uncommittedChanges: DIRTY,
		base: use.baseURL,
		headed: use.headless === false,
		viewport: use.viewport,
		host: { began, ended: host() },
		...body,
	};
	writeFileSync(join(folder, `${name}.json`), `${JSON.stringify(reading, null, '\t')}\n`);
}
