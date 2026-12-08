import { describe, expect, it } from 'vitest';

import { told } from './told.ts';

describe('a done action told', () => {
	it('names the item an action was done to, or counts the items', () => {
		expect([told('Claimed', 'letter-001'), told('Claimed', 1), told('Claimed', 3)]).toEqual([
			'Claimed: letter-001.',
			'Claimed: 1 item.',
			'Claimed: 3 items.',
		]);
	});
});
