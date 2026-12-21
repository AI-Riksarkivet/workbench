import { describe, expect, it } from 'vitest';
import { pickerState } from './view-picker.ts';

// The branches the browser suite does not reach; a kept view, clean or changed, is driven there.
describe('what the view picker says', () => {
	it('says the saved views could not be read, and saves nothing', () => {
		const state = pickerState({
			unreadable: true,
			kept: { name: 'Harbour', dirty: true },
			shared: null,
			linked: null,
		});
		expect(state).toMatchObject({
			label: 'View: your saved views could not be read',
			shown: null,
			refusal: 'Your saved views could not be read.',
		});
	});

	it('names the person’s shared view applied, tagged shared, and never saves over it', () => {
		const state = pickerState({ unreadable: false, kept: null, shared: 'Harbour', linked: 'Old' });
		expect(state).toMatchObject({
			label: 'View: Harbour (shared)',
			shown: 'Harbour',
			tag: 'shared',
			refusal: "A shared view can't be changed. Save it as a new view.",
		});
	});

	it('names a view opened from its link, tagged so, and never saves over it', () => {
		const state = pickerState({ unreadable: false, kept: null, shared: null, linked: 'Salt' });
		expect(state).toMatchObject({
			label: 'View: Salt (from a link)',
			tag: 'from a link',
			refusal: "A shared view can't be changed. Save it as a new view.",
		});
	});

	it('says no view is applied, and what to do before saving', () => {
		const state = pickerState({ unreadable: false, kept: null, shared: null, linked: null });
		expect(state).toMatchObject({
			label: 'View: no view',
			shown: null,
			unsaved: false,
			refusal: 'Apply or make a view first.',
		});
	});
});
