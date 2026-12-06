import { beforeEach, describe, expect, it } from 'vitest';
import { apiFetch, apiUrl, resetTransport, setTransport } from './base';

beforeEach(() => resetTransport());

describe('a transport carries every call', () => {
	it('puts each path on the URL the transport maps it to, through its own fetch', async () => {
		const seen: string[] = [];
		setTransport({
			url: (path) => `/svc${path}`,
			fetch: async (input) => {
				seen.push(input);
				return new Response('{}');
			},
		});
		expect(apiUrl('/api/health')).toBe('/svc/api/health');
		await apiFetch(apiUrl('/api/health'));
		expect(seen).toEqual(['/svc/api/health']);
	});
});
