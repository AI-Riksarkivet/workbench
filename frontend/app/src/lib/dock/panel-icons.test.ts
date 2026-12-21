import { describe, expect, it } from 'vitest';
import { PANELS } from './layout.ts';
import { PANEL_ICONS } from './panel-icons.ts';

describe('the panels’ icons', () => {
	it('gives every panel an icon no other panel has', () => {
		const icons = PANELS.map((panel) => PANEL_ICONS[panel.id]);
		expect(icons.every((icon) => icon !== undefined)).toBe(true);
		expect(new Set(icons).size).toBe(PANELS.length);
	});
});
