import { describe, expect, it } from 'vitest';
import { turns } from './turns.ts';

describe('turns', () => {
	it('runs at most the number given at once, in the order asked, and a failure gives its turn back', async () => {
		const begun: string[] = [];
		const ends = new Map<string, (failed?: boolean) => void>();
		const take = turns(2);
		const work = (name: string) =>
			take(
				() =>
					new Promise<string>((resolve, reject) => {
						begun.push(name);
						ends.set(name, (failed) => (failed ? reject(new Error(name)) : resolve(name)));
					}),
			);
		const asked = [work('a'), work('b'), work('c'), work('d')];
		expect(begun).toEqual(['a', 'b']);

		ends.get('b')!(true);
		await expect(asked[1]).rejects.toThrow('b');
		expect(begun).toEqual(['a', 'b', 'c']);

		ends.get('a')!();
		await expect(asked[0]).resolves.toBe('a');
		expect(begun).toEqual(['a', 'b', 'c', 'd']);
	});
});
