import type { Page } from '@playwright/test';
import { ipc } from './mock-annotations';
import type { Draft, Row } from './mock-projects';

/** A label row as the annotator serves one, with `over` its own values. */
export const labelRow = (over: Row): Row => ({
	shape_type: 'bbox',
	x: 0,
	y: 0,
	width: 0,
	height: 0,
	rotation: 0,
	polygon: [],
	time_start: 0,
	time_end: 0,
	time_base_num: 1,
	time_base_den: 25,
	text: '',
	parent_id: '',
	char_start: null,
	char_end: null,
	label: '',
	status: 'accepted',
	source: 'human',
	reviewer: '',
	confidence: null,
	uncertainty: null,
	model_version: '',
	group: '',
	metadata: '',
	links: '',
	...over,
});

/** The labels of the task opened next are `rows` and the `links` between them, under the time base `base`, as the
 *  annotator names it. */
export async function serveLabels(
	page: Page,
	rows: Row[],
	base: string,
	links: Draft['links'] = [],
): Promise<void> {
	const body = Buffer.from(ipc(rows, links, { time_base: base }));
	await page.route('**/api/annotations/**', async (route) => {
		if (route.request().method() !== 'GET' || route.request().url().includes('/versions'))
			return route.fallback();
		await route.fulfill({
			body,
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': '0',
			},
		});
	});
}
