import { describe, expect, it } from 'vitest';

import { told, toldSent } from './told.ts';

describe('a done action told', () => {
	it('names the item an action was done to, or counts the items', () => {
		expect([told('Claimed', 'letter-001'), told('Claimed', 1), told('Claimed', 3)]).toEqual([
			'Claimed: letter-001.',
			'Claimed: 1 item.',
			'Claimed: 3 items.',
		]);
	});

	it('counts what a send sent, and tells the new from the ones already there only where some were', () => {
		expect([toldSent(2, 0), toldSent(1, 0), toldSent(2, 1)]).toEqual([
			'Sent 2 items.',
			'Sent 1 item.',
			'Sent 2 items: 1 new, 1 already in the project.',
		]);
	});
});
