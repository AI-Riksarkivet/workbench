import { afterEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from './config.ts';

const services = { viewer: '/api/viewer', search: '/api/search', annotator: '/api/annotator' };

/** A `/config.json` answering `body`. */
const serving =
	(body: unknown): typeof fetch =>
	async () =>
		Response.json(body);

const signIn = (issuer: string): unknown => ({
	issuer,
	clientId: 'workbench-app',
	scopes: ['openid'],
	services,
});

afterEach(() => {
	vi.useRealTimers();
});

describe('a /config.json that did not come', () => {
	const dropped = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
	const replaced = async (): Promise<Response> => new Response('no upstream', { status: 503 });
	const comes = (): Promise<Response> =>
		Promise.resolve(Response.json(signIn('https://id.example/realms/w')));

	it('is asked for again, and the app starts on the answer', async () => {
		vi.useFakeTimers();
		const fetch = vi.fn<typeof globalThis.fetch>(comes);
		fetch.mockImplementationOnce(dropped).mockImplementationOnce(replaced);
		const read = readConfig(fetch, 'https://wb.example');
		await vi.runAllTimersAsync();
		expect(await read).toMatchObject({ off: false });
	});

	it('is given up on after the waits every read has, saying why', async () => {
		vi.useFakeTimers();
		const fetch = vi.fn<typeof globalThis.fetch>(dropped);
		const read = readConfig(fetch, 'https://wb.example');
		await vi.runAllTimersAsync();
		expect(await read).toEqual({ error: expect.stringMatching(/could not be read/) });
		expect(fetch).toHaveBeenCalledTimes(4);
	});
});

describe('the issuer /config.json names', () => {
	it.each([
		['an https issuer', 'https://id.example/realms/w', 'https://wb.example'],
		[
			'an http issuer on a loopback host',
			'http://localhost:8080/realms/w',
			'http://localhost:5173',
		],
		['a same-origin path on an https page', '/oidc', 'https://wb.example'],
	])('is accepted: %s', async (_case, issuer, origin) => {
		expect(await readConfig(serving(signIn(issuer)), origin)).toMatchObject({ off: false });
	});

	it.each([
		['an http issuer on another host', 'http://id.example/realms/w', 'https://wb.example'],
		['a same-origin path on an http page that is not loopback', '/oidc', 'http://wb.example'],
	])('is refused: %s', async (_case, issuer, origin) => {
		expect(await readConfig(serving(signIn(issuer)), origin)).toEqual({
			error: expect.stringMatching(/not https/),
		});
	});
});
