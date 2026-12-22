import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_LOOK,
	LabelLookChoice,
	MOST_PROJECTS,
	keptLook,
	unseen,
	type PartName,
} from './label-look.svelte.ts';

/** A browser's storage: what it holds, and whether it takes a write. */
function storage(held: Record<string, string> = {}) {
	const values = new Map(Object.entries(held));
	const store = {
		full: false,
		values,
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			if (store.full) throw new DOMException('the quota has been exceeded', 'QuotaExceededError');
			values.set(key, value);
		},
	};
	return store;
}

function browserWith(held: Record<string, string> = {}, tab: Record<string, string> = {}) {
	const local = storage(held);
	const session = storage(tab);
	vi.stubGlobal('localStorage', local);
	vi.stubGlobal('sessionStorage', session);
	return { local, session };
}

afterEach(() => vi.unstubAllGlobals());

describe('how a person sees the labels, as their browser keeps it', () => {
	it('is read back as kept, each thing it holds no valid value of as it is by default', () => {
		const look = {
			fill: { shown: false, opacity: 0.3 },
			outline: { shown: true, opacity: 1 },
			masks: { shown: false, opacity: 0 },
			names: false,
			without: ['polygon'],
		};
		expect(keptLook(JSON.stringify(look))).toEqual(look);
		for (const raw of [null, '{not json', '[]', '"fill"'])
			expect(keptLook(raw)).toEqual(DEFAULT_LOOK);
		expect(
			keptLook(
				JSON.stringify({
					fill: { shown: 'no', opacity: 0.3 },
					outline: { shown: false, opacity: 1.2 },
					masks: 0.45,
					names: 1,
					without: ['mask', 'bbox', 3],
				}),
			),
		).toEqual({
			...DEFAULT_LOOK,
			fill: { shown: true, opacity: 0.3 },
			outline: { shown: false, opacity: DEFAULT_LOOK.outline.opacity },
			without: ['bbox'],
		});
	});

	it('leaves nothing to see of a shape whose kind is left out, or once every part it is seen by is switched off', () => {
		const without = (...parts: PartName[]) => ({
			...DEFAULT_LOOK,
			...Object.fromEntries(parts.map((name) => [name, { shown: false, opacity: 1 }])),
		});
		const gone = (look: typeof DEFAULT_LOOK) =>
			['bbox', 'polygon', 'polyline', 'keypoint', 'mask', 'tag'].filter((s) => unseen(s, look));
		expect(gone(DEFAULT_LOOK)).toEqual([]);
		expect(gone({ ...DEFAULT_LOOK, without: ['polygon'] })).toEqual(['polygon']);
		// A box is still seen by its fill; what is inside a point is too small to see it by.
		expect(gone(without('outline'))).toEqual(['polyline', 'keypoint']);
		expect(gone(without('fill', 'outline'))).toEqual(['bbox', 'polygon', 'polyline', 'keypoint']);
		expect(gone(without('masks'))).toEqual(['mask']);
	});

	it('is one look for every project and each project’s own classes, on the next page too; the hidden ones for the tab', () => {
		const { local } = browserWith();
		const first = new LabelLookChoice();
		expect(first.changed).toBe(false);
		first.setPart('outline', { opacity: 0.5 });
		first.setNames(false);
		first.setKind('polyline', false);
		first.setClass('maps', 'river', { colour: '#0044ff' });
		first.setClass('maps', 'road', { opacity: 0.4 });
		first.setClass('letters', 'river', { colour: '#aa0000', opacity: 0.2 });
		first.setHidden('maps', 'road', true);
		first.setHidden('maps', 'town', true);
		first.setHidden('maps', 'town', false);

		const next = new LabelLookChoice();
		expect(next.look).toEqual({
			...DEFAULT_LOOK,
			outline: { shown: true, opacity: 0.5 },
			names: false,
			without: ['polyline'],
		});
		expect(next.changed).toBe(true);
		expect([...next.classes('maps')]).toEqual([
			['river', { colour: '#0044ff' }],
			['road', { opacity: 0.4 }],
		]);
		expect([...next.classes('letters')]).toEqual([['river', { colour: '#aa0000', opacity: 0.2 }]]);
		expect([...next.hidden('maps')]).toEqual(['road']);

		// Given back what is its own, a class is no more kept, nor a project that holds none.
		next.setClass('letters', 'river', null);
		expect(next.classes('letters').size).toBe(0);
		next.reset();
		browserWith(Object.fromEntries(local.values), {});
		const later = new LabelLookChoice();
		expect(later.changed).toBe(false);
		expect(later.classes('letters').size).toBe(0);
		expect(later.classes('maps').size).toBe(2);
		expect(later.hidden('maps').size).toBe(0);
	});

	it('keeps the classes of so many projects at most, the one set longest ago the first to go', () => {
		browserWith();
		const choice = new LabelLookChoice();
		for (let k = 0; k < MOST_PROJECTS; k += 1) choice.setClass(`p${k}`, 'a', { opacity: 0.5 });
		// Set again, the first is the latest.
		choice.setClass('p0', 'b', { opacity: 0.5 });
		choice.setClass('new', 'a', { opacity: 0.5 });
		const kept = new LabelLookChoice();
		expect([...kept.classes('p0').keys()]).toEqual(['a', 'b']);
		expect(kept.classes('p1').size).toBe(0);
		expect(kept.classes('p2').size).toBe(1);
		expect(kept.classes('new').size).toBe(1);
	});

	it('leaves out what is no colour, no opacity or no class, and keeps the rest', () => {
		browserWith(
			{
				'workbench-class-look': JSON.stringify([
					{
						project: 'maps',
						classes: [
							['river', { colour: 'url(x)', opacity: 0.4 }],
							['road', { colour: '#12345', opacity: 7 }],
							['town', { colour: '#123456' }],
							[3, { colour: '#123456' }],
							'field',
						],
					},
					{ project: 'letters', classes: [['stamp', { opacity: null }]] },
					{ project: 7, classes: [] },
					null,
				]),
			},
			{
				'workbench.hidden-classes': JSON.stringify([['maps', ['road', 3]], ['letters', 'all'], 5]),
			},
		);
		const choice = new LabelLookChoice();
		expect([...choice.classes('maps')]).toEqual([
			['river', { opacity: 0.4 }],
			['town', { colour: '#123456' }],
		]);
		expect(choice.classes('letters').size).toBe(0);
		expect([...choice.hidden('maps')]).toEqual(['road']);
		expect(choice.hidden('letters').size).toBe(0);
	});

	it('lasts the page where storage is refused, and takes what another tab kept meanwhile where it is not', () => {
		const { local } = browserWith();
		const choice = new LabelLookChoice();
		// Another tab's class of the same project, kept after this one read them.
		new LabelLookChoice().setClass('maps', 'river', { opacity: 0.3 });
		choice.setClass('maps', 'road', { opacity: 0.4 });
		expect([...choice.classes('maps').keys()]).toEqual(['river', 'road']);
		// And what it set of every label.
		new LabelLookChoice().setPart('fill', { shown: false });
		choice.setNames(false);
		expect(new LabelLookChoice().look).toEqual({
			...DEFAULT_LOOK,
			fill: { ...DEFAULT_LOOK.fill, shown: false },
			names: false,
		});

		// Past the quota nothing more is kept, and all that is set since is still this page's.
		local.full = true;
		choice.setPart('outline', { shown: false });
		choice.setKind('bbox', false);
		choice.setClass('maps', 'town', { opacity: 0.5 });
		choice.setClass('maps', 'field', { opacity: 0.6 });
		expect([choice.look.outline.shown, choice.look.without]).toEqual([false, ['bbox']]);
		expect([...choice.classes('maps').keys()]).toEqual(['river', 'road', 'town', 'field']);

		// No storage at all, as with site data blocked.
		vi.unstubAllGlobals();
		const denied = {
			get: () => {
				throw new DOMException('denied', 'SecurityError');
			},
		};
		vi.stubGlobal('localStorage', new Proxy({}, denied));
		vi.stubGlobal('sessionStorage', new Proxy({}, denied));
		const alone = new LabelLookChoice();
		alone.setHidden('maps', 'road', true);
		alone.setClass('maps', 'road', { colour: '#123456' });
		expect([...alone.hidden('maps')]).toEqual(['road']);
		expect(alone.classes('maps').get('road')).toEqual({ colour: '#123456' });
	});
});
