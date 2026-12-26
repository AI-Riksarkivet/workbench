import { expect, it } from 'vitest';
import { unshownCut } from './graph-footer.ts';

it('what expanding nodes left out is one count in the footer, and each node with its own in its tooltip', () => {
	expect(unshownCut([])).toBeNull();
	expect(
		unshownCut([
			{ name: 'The harbour', more: 1_042 },
			{ name: 'The fleet', more: 1 },
		]),
	).toEqual({
		text: '1,043 neighbours not shown',
		detail:
			'Expanding a node adds the most related to it: 1,042 more relate to The harbour, 1 more relates to The fleet.',
	});
});
