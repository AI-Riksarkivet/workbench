import { TYPE_ICONS } from '@workbench/graph';
import { expect, it } from 'vitest';
import { hueOf, typeLook } from './node-types.ts';

it('shows a type the extraction writes as itself, in any case, and another by its own words', () => {
	expect(['PERSON', 'Person', 'SPICE_TRADE', ''].map((type) => typeLook(type).name)).toEqual([
		'Person',
		'Person',
		'Spice trade',
		'Untyped',
	]);
	expect([hueOf('Person'), hueOf('SPICE_TRADE')]).toEqual([0, undefined]);
	expect(typeLook('SPICE_TRADE').icon).toBe('other');
	expect(TYPE_ICONS).toHaveProperty(typeLook('VESSEL').icon);
});
