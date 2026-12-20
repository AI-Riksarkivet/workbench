import { describe, expect, it } from 'vitest';
import {
	readUserState,
	writeUserState,
	type UserStateReader,
	type UserStateWriter,
} from '#lib/explore/user-state.ts';

/**
 * The three outcomes, and above all the difference between "you have nothing saved" and "we cannot read
 * what you have". Conflating them is what destroys a person's work: told the document is empty, the canvas
 * seeds a fresh one and the next autosave overwrites a record that is still there. The stubs hand back the
 * `ApiResult` a transport answers. A document read back, and one never saved, are read through the browser's
 * own store in `browser-user-state.test.ts`.
 */
/** A store that answered with a status. */
const refused =
	(status: number, detail = ''): UserStateReader =>
	async () => ({ ok: false, status, detail });
const writeAnswered = (): UserStateWriter => async () => ({ ok: true, data: {} });
const writeRefused =
	(status: number): UserStateWriter =>
	async () => ({ ok: false, status, detail: '' });

describe('readUserState', () => {
	it('a 409 is UNREADABLE, never absent — this is the data-loss case', async () => {
		const got = await readUserState(
			'workflow-graph',
			refused(409, 'your saved workflow-graph exists but cannot be read'),
		);

		expect(got.status).toBe('unreadable');
		// The message has to reach the user: "we could not read it" and "you have nothing" look identical
		// on a blank canvas, and only one of them means their work is still there.
		expect(got).toHaveProperty('detail', expect.stringContaining('cannot be read'));
	});

	it('a transport that rejects is unreadable too, never absent', async () => {
		// It must not escape as an unhandled rejection, and must not read as empty.
		const offline: UserStateReader = async () => {
			throw new Error('failed to fetch');
		};

		expect((await readUserState('workflow-graph', offline)).status).toBe('unreadable');
	});

	it('a 500 is unreadable — any non-answer is, since none of them mean "empty"', async () => {
		expect((await readUserState('saved-views', refused(500))).status).toBe('unreadable');
	});
});

describe('writeUserState', () => {
	it('reports that the store took the document', async () => {
		expect(await writeUserState('saved-views', [{ name: 'a' }], writeAnswered())).toBe(true);
	});

	it('a refused write is false', async () => {
		expect(await writeUserState('workflow-graph', { nodes: [] }, writeRefused(409))).toBe(false);
	});
});
