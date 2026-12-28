import { expect, test } from 'vitest';
import { zoomedBy, zoomLevel } from './zoom.ts';

test('a picture is zoomed between its ends, and one whose fit is past an end only back from it', () => {
	expect(zoomedBy(0.06, 0.5)).toBe(0.05);
	expect(zoomedBy(40, 2)).toBe(50);
	// A sheet of 60,000 pixels fits at 2 %, a picture of 8 at 11,200 %.
	expect(zoomedBy(0.02, 0.5)).toBe(0.02);
	expect(zoomedBy(0.02, 2)).toBe(0.04);
	expect(zoomedBy(112, 2)).toBe(112);
	expect(zoomedBy(112, 0.5)).toBe(56);
});

test('a zoom is said in percent, a close one in times, and one too far off for a percent as less than one', () => {
	expect([0.0000001, 0.02, 1, 99.4, 100, 1e4].map(zoomLevel)).toEqual([
		'<1%',
		'2%',
		'100%',
		'9940%',
		'100×',
		'10,000×',
	]);
});
