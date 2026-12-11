import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The suite's test films (`e2e/films/`), written before any test runs when they are not the ones the script and the lock
 * would write now: the stamp `scripts/test_films.py` leaves beside them names the digest of the two (its `made_by`), and
 * this computes the same one. They are not kept in git; `dagger call app-end-to-end` writes them in a container of their
 * own, with the same stamp, so this finds them current there and runs nothing.
 */
const ROOT = new URL('../../../', import.meta.url);
const STAMP = new URL('./films/made-by.txt', import.meta.url);

export default function globalSetup(): void {
	const digest = createHash('sha256');
	for (const file of ['scripts/test_films.py', 'uv.lock']) {
		digest.update(readFileSync(new URL(file, ROOT)));
		digest.update('\0');
	}
	const want = digest.digest('hex');
	if (existsSync(STAMP) && readFileSync(STAMP, 'utf8').trim() === want) return;
	const run = spawnSync(
		'uv',
		['run', '--frozen', '--group', 'films', 'python', 'scripts/test_films.py'],
		{ cwd: fileURLToPath(ROOT), stdio: 'inherit' },
	);
	if (run.status !== 0)
		throw new Error(
			`the test films could not be written (scripts/test_films.py exited ${run.status ?? run.signal})`,
		);
}
