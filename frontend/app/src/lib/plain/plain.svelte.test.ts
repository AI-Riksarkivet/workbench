import { beforeEach, describe, expect, it } from 'vitest';
import { plain } from './plain.svelte.ts';

// The rows of a set-up graph's selection, as the Rows panel names them.

describe('the rows of several nodes of a set-up graph', () => {
	beforeEach(() => plain.setUp('graph', { shape: 'edges', source: 'src', target: 'dst' }));

	const nodes = (n: number): string[] => Array.from({ length: n }, (_, i) => `s:${i}`);

	it('are of every one of them, up to the most a read names', () => {
		plain.pickNodes(nodes(100), 'Uppsala and its neighbours');
		expect(plain.node).toMatchObject({ name: 'Uppsala and its neighbours' });
		expect(plain.node).toHaveProperty('with.length', 99);
	});

	it('are of the first past that, and say so', () => {
		plain.pickNodes(nodes(131), 'Uppsala and its neighbours');
		expect(plain.node).toMatchObject({
			name: 'the first 100 of the 131 nodes of Uppsala and its neighbours',
		});
		expect(plain.node).toHaveProperty('with.length', 99);
	});
});
