import { describe, expect, it } from 'vitest';
import type { LayoutConfig } from '@ui-kit/core/dock';
import { defaultLayout, rearranged, type LayoutFit } from './layout.ts';
import { openWorkbenchStore, viewsOf, type ViewSnapshot } from './store.ts';
import type { SharedView } from '#lib/api/views.api.ts';
import type { SavedQuery } from '#lib/query/saved.ts';
import { DockViews, readSharedView, type SharedViewsDoor } from './views.svelte.ts';

/** A `Storage` over a Map: the test environment has no DOM. */
function memoryStorage(initial: Record<string, string> = {}): Storage {
	const kept = new Map(Object.entries(initial));
	return {
		getItem: (key) => kept.get(key) ?? null,
		setItem: (key, value) => void kept.set(key, value),
		removeItem: (key) => void kept.delete(key),
		clear: () => kept.clear(),
		key: (index) => [...kept.keys()][index] ?? null,
		get length() {
			return kept.size;
		},
	};
}

const resultsOnly: LayoutConfig = { root: { tabs: ['results'], activeTabIndex: 0 } };

const D = 'archive~field$survey';
const FIT: LayoutFit = {
	kind: 'image',
	gates: {
		results: null,
		player: null,
		row: null,
		neighbours: null,
		atlas: null,
		graph: null,
		tree: null,
		query: null,
		schema: null,
		reads: null,
	},
};
const LABELS = '019b000000017000800000000000000a';
const ATLAS = { place: 'vector', vector: 'embedding', color: 'site' } as const;

/** The views' state model over a store, with what is on screen in `live`. */
async function viewsOver(storage: Storage, dataset = D, door: SharedViewsDoor | null = null) {
	const store = await openWorkbenchStore(null, () => storage);
	const live: {
		layout: LayoutConfig;
		view: () => ViewSnapshot;
		setups: ViewSnapshot['setups'];
		thumbs: boolean;
		placement: ViewSnapshot['placement'];
		labels: string[];
	} = {
		layout: defaultLayout(),
		setups: {},
		thumbs: false,
		placement: 'grid',
		labels: [],
		view: () => ({
			layout: live.layout,
			table: null,
			setups: live.setups,
			q: null,
			node: null,
			entity: null,
			filters: [],
			thumbs: live.thumbs,
			placement: live.placement,
			labels: live.labels,
			only: false,
			asked: null,
		}),
	};
	const views = new DockViews(
		viewsOf(store, dataset),
		() => live.view(),
		(saved, now) => rearranged(saved, now, FIT.kind),
		door,
	);
	await views.refresh();
	return { views, live };
}

describe('the named views', () => {
	it('refuses every write while the stored views cannot be read', async () => {
		const stored = JSON.stringify({ views: 'not a list' });
		const storage = memoryStorage({ 'workbench-dock:local': stored });
		const { views } = await viewsOver(storage);
		expect(views.phase).toBe('unreadable');

		expect(await views.saveAs('X')).toBe(false);
		expect(await views.rename('a', 'Y')).toBe(false);
		expect(await views.remove('a')).toBe(false);
		expect(views.lastError).toMatch(/refused/);
		expect(storage.getItem('workbench-dock:local')).toBe(stored);
	});

	it('marks the active view modified when the dock moves away from it, and clears it on the way back', async () => {
		const { views, live } = await viewsOver(memoryStorage());
		expect(await views.saveAs('Both')).toBe(true);
		expect(views.dirty).toBe(false);

		live.layout = resultsOnly;
		views.touch();
		expect(views.dirty).toBe(true);

		live.layout = defaultLayout();
		views.touch();
		expect(views.dirty).toBe(false);
	});

	it('takes the saved arrangement as the new baseline', async () => {
		const { views, live } = await viewsOver(memoryStorage());
		await views.saveAs('Both');
		live.layout = resultsOnly;
		views.touch();
		expect(await views.save()).toBe(true);
		expect(views.dirty).toBe(false);
		expect(views.select(views.activeId ?? '')).toMatchObject({
			status: 'ok',
			view: { layout: resultsOnly },
		});
	});

	it('keeps a plain table’s set-ups the atlas’s pictures switch and the labels shown with the view, also when shared, marks a changed set-up modified, and one view of a dataset default', async () => {
		const storage = memoryStorage();
		const { views, live } = await viewsOver(storage);
		live.setups = { atlas: ATLAS };
		live.thumbs = true;
		live.placement = 'points';
		live.labels = [LABELS];
		await views.saveAs('By site');
		live.setups = {};
		live.thumbs = false;
		live.placement = 'grid';
		live.labels = [];
		expect(views.dirty).toBe(true);
		await views.saveAs('Plain');
		const [plainId, siteId] = views.views.map((v) => v.id);
		await views.toggleDefault(siteId ?? '');
		await views.toggleDefault(plainId ?? '');

		const reopened = (await viewsOver(storage)).views;
		const other = (await viewsOver(storage, 'scans~')).views;
		expect(reopened.select(siteId ?? '')).toMatchObject({
			status: 'ok',
			view: { setups: { atlas: ATLAS }, thumbs: true, placement: 'points', labels: [LABELS] },
		});
		expect(reopened.select(plainId ?? '')).toMatchObject({
			view: { thumbs: false, placement: 'grid', labels: [], only: false, asked: null },
		});
		expect([reopened.defaultId, other.views]).toEqual([plainId, []]);

		// Shared, its snapshot goes to the door as JSON and another reader's copy is read back from what it answers.
		let kept: SharedView | null = null;
		const door: SharedViewsDoor = {
			list: async () => ({ ok: true, data: { views: [], more: false } }),
			share: async (name, snapshot) => {
				kept = {
					view_id: 'shared-1',
					owner: 'user:barbara',
					dataset: D,
					name,
					snapshot: JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>,
					shared_at: '2026-11-29T00:00:00Z',
				};
				return { ok: true, data: kept };
			},
			stop: async () => ({ ok: true, data: null }),
		};
		expect(await (await viewsOver(storage, D, door)).views.share(siteId ?? '')).toBe(true);
		expect(kept && readSharedView(kept)).toMatchObject({
			status: 'ok',
			view: { thumbs: true, placement: 'points', labels: [LABELS] },
		});
	});

	it.each([
		['set-up', { setups: { atlas: { place: 'columns', x: '' } } }, 'its set-up'],
		['labels', { labels: ['../secrets'] }, 'of the labels it showed'],
		['query', { queries: [{ name: 'Count', asked: { text: 'SELECT 1' } }] }, 'its queries'],
	])(
		'refuses to apply a stored view whose %s does not read, and says why',
		async (_what, held, why) => {
			const stored = JSON.stringify({
				views: [
					{
						id: 'v',
						name: 'Bad',
						dataset: D,
						layout: defaultLayout(),
						updated: '2026-11-16T00:00:00Z',
						...held,
					},
				],
			});
			const { views } = await viewsOver(memoryStorage({ 'workbench-dock:local': stored }));
			expect(views.select('v')).toEqual({
				status: 'unreadable',
				detail: expect.stringContaining(why),
			});
		},
	);

	it('adds no query to a view whose own do not read, so what it holds is not lost', async () => {
		const stored = JSON.stringify({
			views: [
				{
					id: 'v',
					name: 'Bad',
					dataset: D,
					layout: defaultLayout(),
					updated: '2026-11-16T00:00:00Z',
					queries: [{ name: 'Count', asked: { text: 'SELECT 1' } }],
				},
			],
		});
		const storage = memoryStorage({ 'workbench-dock:local': stored });
		const { views } = await viewsOver(storage);
		const query: SavedQuery = {
			name: 'Every one',
			asked: { language: 'sql', text: 'SELECT 2', parameters: {} },
		};
		expect(await views.keepQuery('v', query)).toBe(false);
		expect(views.lastError).toBe('Save query failed — not saved');
		expect(storage.getItem('workbench-dock:local')).toBe(stored);
	});

	it('deleting the active view leaves the arrangement on screen as the draft', async () => {
		const { views, live } = await viewsOver(memoryStorage());
		await views.saveAs('Both');
		const id = views.activeId ?? '';
		expect(await views.remove(id)).toBe(true);
		expect(views.activeId).toBeNull();
		expect(views.views).toEqual([]);
		expect(live.layout).toEqual(defaultLayout());
	});
});
