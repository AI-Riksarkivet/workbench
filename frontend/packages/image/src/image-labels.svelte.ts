/**
 * The labels shown over one picture, or over a film's frames: a layer of shapes for each set of them, in the order given,
 * their name chips, and what the reader points at and presses. Read only: no tool and no handle. One a picture, made by
 * the app and kept by it, so two on a page share nothing.
 */
import type { MarkBox } from '@workbench/gpu/pointer-card';
import type { Table } from 'apache-arrow';
import { untrack } from 'svelte';
import {
	AnnotationLayer,
	CHIP_HEIGHT_PX,
	type AnnotationStyle,
	type NameChip,
} from './labels/AnnotationLayer.ts';
import { byClass } from './labels/by-class.ts';
import { chipWidth } from './labels/chip-width.ts';
import type { LinkEdge } from './labels/link-path.ts';
import type { Track } from './labels/tracks.ts';
import type { ImageStageContext, ViewportBounds } from './stage/ImageStage.svelte';

/** The labels of one table. */
export interface LabelSet {
	/** What this set is known by among those shown. */
	key: string;
	/** A row a label (the package's README says which columns are read). */
	table: Table;
	/** Each class's colour, `#rrggbb`; the empty name's is that of a label with no class. */
	colours: ReadonlyMap<string, string>;
	/** How its shapes are drawn beside another set's. A set handed again with the same object keeps its layer, and what
	 *  of the rest below is the same object is not read again. */
	style?: Partial<AnnotationStyle>;
	/** Said after the class on each of its name chips. */
	suffix?: string;
	/** On a film: the objects followed through it, and the frame each other shape is drawn on, by its row. */
	tracks?: readonly Track[];
	pinned?: ReadonlyMap<number, number>;
	/** Lines from one row's shape to another's. */
	links?: readonly LinkEdge[];
	/** What the performance readout calls it. */
	perfName?: string;
}

/** A label: the key of its set and its row in that set's table. */
export interface LabelAt {
	key: string;
	row: number;
}

/** The label the pointer is on, where on the picture's element, and the box of what it is on there, in CSS pixels. */
export interface PointedLabel extends LabelAt {
	x: number;
	y: number;
	mark: MarkBox;
}

interface Slot {
	layer: AnnotationLayer;
	set: LabelSet;
	chips: NameChip[];
}

/** How far a press may travel and still be a press rather than a pan, in CSS pixels. */
const PRESS_SLOP_PX = 4;

/** Nothing is done to a label here but choosing one, so the one pointed at keeps its class's colour, drawn stronger: the
 *  highlight's is the one selected's alone. */
const READ_ONLY: Partial<AnnotationStyle> = { pointed: 'own' };

const same = (a: LabelAt | null, b: LabelAt | null): boolean =>
	a === b || (a !== null && b !== null && a.key === b.key && a.row === b.row);

export class ImageLabels {
	/** What the pointer is on. */
	pointed = $state.raw<PointedLabel | null>(null);
	/** The picture's view and size, which the chips and the card beside the pointer are placed by. */
	view = $state.raw({ zoom: 1, panX: 0, panY: 0, width: 0, height: 0 });
	/** The element the picture's wheel zooms on. */
	wheelTarget = $state.raw<HTMLElement | null>(null);
	#selected = $state.raw<LabelAt | null>(null);
	#stage: ImageStageContext | null = null;
	/** Puts the labels away from the picture they are over. */
	#leave: (() => void) | null = null;
	#slots = $state.raw<readonly Slot[]>([]);
	/** The sets asked for last, which a picture that opens later draws. */
	#sets: readonly LabelSet[] = [];
	/** The unit of each set's own time shown now, on a film. */
	#unitOf: (key: string) => number | null = () => null;
	#pressed: { x: number; y: number } | null = null;
	/** Told of the label pressed, null for a press beside them all. While it is null nothing is offered to press. */
	onpick: ((label: LabelAt | null) => void) | null = null;

	/** The label drawn selected. */
	get selected(): LabelAt | null {
		return this.#selected;
	}

	/** Every set's name chips, a later set's left out where they would lie over an earlier's. */
	readonly chips = $derived.by((): { key: string; chips: NameChip[] }[] => {
		const { zoom } = this.view;
		const taken: { x0: number; x1: number; y: number }[] = [];
		return this.#slots.map(({ set: { key, suffix = '' }, chips }) => {
			const shown = chips.filter((chip) => {
				const x0 = chip.x * zoom;
				const x1 = x0 + chipWidth(chip.text + suffix);
				const y = chip.y * zoom;
				if (taken.some((t) => x0 < t.x1 && t.x0 < x1 && Math.abs(t.y - y) < CHIP_HEIGHT_PX))
					return false;
				taken.push({ x0, x1, y });
				return true;
			});
			return {
				key,
				chips: suffix ? shown.map((chip) => ({ ...chip, text: chip.text + suffix })) : shown,
			};
		});
	});

	/** The picture's stage is set up, its first picture drawn; what it answers puts the labels away with it, unless they
	 *  are over another picture since. They are over one at a time: two pictures that change places hand each its labels
	 *  before the other let go of them. */
	attach(stage: ImageStageContext): () => void {
		this.#leave?.();
		this.#stage = stage;
		const target = stage.image.pointerTarget;
		this.wheelTarget = target;
		this.moved(stage.image.getViewportBounds());
		target.addEventListener('pointermove', this.#onmove);
		target.addEventListener('pointerleave', this.#onleave);
		target.addEventListener('pointerdown', this.#ondown);
		target.addEventListener('pointerup', this.#onup);
		target.addEventListener('pointercancel', this.#oncancel);
		this.draw(this.#sets);
		const leave = (): void => {
			if (this.#leave !== leave) return;
			this.#leave = null;
			target.removeEventListener('pointermove', this.#onmove);
			target.removeEventListener('pointerleave', this.#onleave);
			target.removeEventListener('pointerdown', this.#ondown);
			target.removeEventListener('pointerup', this.#onup);
			target.removeEventListener('pointercancel', this.#oncancel);
			for (const { layer } of this.#slots) layer.destroy();
			this.#slots = [];
			this.#stage = null;
			this.#pressed = null;
			this.wheelTarget = null;
			this.pointed = null;
		};
		this.#leave = leave;
		return leave;
	}

	/** Show `sets`, the first undermost; a picture that is not there yet shows them once it is. */
	draw(sets: readonly LabelSet[]): void {
		this.#sets = sets;
		const stage = this.#stage;
		// Read by nobody: an effect that hands the sets over follows what it made them of, not what is drawn here.
		if (stage !== null) untrack(() => this.#draw(stage, sets));
	}

	#draw(stage: ImageStageContext, sets: readonly LabelSet[]): void {
		const kept = this.#slots;
		const slots = sets.map((set, i): Slot => {
			const was = kept[i];
			const layer = was && was.set.style === set.style ? was.layer : this.#layer(stage, set);
			if (was !== undefined && was.layer !== layer) was.layer.destroy();
			const before = was?.layer === layer ? was.set : null;
			const read = before?.table !== set.table;
			if (read) layer.load(set.table);
			if (read || before.tracks !== set.tracks || before.pinned !== set.pinned)
				layer.setTracks(set.tracks ?? [], new Set(), set.pinned ?? new Map());
			if (read || before.links !== set.links) layer.setLinks([...(set.links ?? [])]);
			layer.setLayerConfig(byClass(set.colours));
			return { layer, set, chips: was?.layer === layer ? was.chips : [] };
		});
		for (const gone of kept.slice(sets.length)) gone.layer.destroy();
		this.#slots = slots;
		this.pointed = null;
		this.#present();
		this.#highlight();
		for (const { layer, set } of slots)
			layer.showChips(
				(chips) =>
					(this.#slots = this.#slots.map((one) => (one.layer === layer ? { ...one, chips } : one))),
				(text) => chipWidth(text + (set.suffix ?? '')),
			);
		void document.fonts.ready.then(() => {
			for (const { layer } of slots)
				if (this.#slots.some((one) => one.layer === layer)) layer.measureChipsAgain();
		});
	}

	#layer(stage: ImageStageContext, { style, perfName }: LabelSet): AnnotationLayer {
		const layer = new AnnotationLayer(stage.image, stage.picture, {
			style: { ...READ_ONLY, ...style },
			paintAhead: false,
		});
		layer.meter = stage.meter;
		layer.meterName = perfName ?? 'labels';
		layer.setViewport(stage.image.getViewportBounds());
		return layer;
	}

	/** The picture's view moved. */
	moved(bounds: ViewportBounds): void {
		const image = this.#stage?.image;
		if (!image) return;
		this.view = {
			zoom: image.scale,
			panX: image.panX,
			panY: image.panY,
			width: bounds.width * image.scale,
			height: bounds.height * image.scale,
		};
		for (const { layer } of this.#slots) layer.setViewport(bounds);
		this.#pointAgain();
	}

	/** A film stands at another moment: `unitOf` answers it in the whole units of each set's tracks, null for a set of none. */
	show(unitOf: (key: string) => number | null): void {
		this.#unitOf = unitOf;
		this.#present();
	}

	#present(): void {
		for (const { layer, set } of this.#slots) {
			const unit = this.#unitOf(set.key);
			if (unit !== null) layer.setTime(unit);
		}
		this.#pointAgain();
	}

	/** Light up `label`, as a list beside the picture points at it, or nothing. */
	light(label: LabelAt | null): void {
		for (const { layer, set } of this.#slots)
			layer.hover(label?.key === set.key ? label.row : null);
	}

	/** Draw `label` as the one selected, or none. */
	select(label: LabelAt | null): void {
		if (same(label, this.#selected)) return;
		this.#selected = label;
		this.#highlight();
	}

	#highlight(): void {
		const at = this.#selected;
		for (const { layer, set } of this.#slots) layer.highlight(at?.key === set.key ? at.row : null);
	}

	/** Press `label`, or beside them all: it is selected, and `onpick` told. */
	pick(label: LabelAt | null): void {
		this.select(label);
		this.onpick?.(label);
	}

	/** What is under a pointer that rests on a label is found again: the label moved from under it, or left the picture. */
	#pointAgain(): void {
		if (this.pointed !== null) this.#point(this.pointed.x, this.pointed.y);
	}

	/** Where a pointer is, in CSS pixels from the top left of the picture's element. */
	#place(image: ImageStageContext['image'], e: PointerEvent): { x: number; y: number } {
		const box = image.pointerTarget.getBoundingClientRect();
		return { x: e.clientX - box.left, y: e.clientY - box.top };
	}

	#onmove = (e: PointerEvent): void => {
		const image = this.#stage?.image;
		if (!image || e.buttons !== 0) return;
		const { x, y } = this.#place(image, e);
		this.#point(x, y);
		if (this.onpick) image.pointerTarget.style.cursor = this.pointed === null ? 'grab' : 'pointer';
	};

	#ondown = (e: PointerEvent): void => {
		this.#pressed = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
		this.#onleave();
	};

	#oncancel = (): void => {
		this.#pressed = null;
	};

	#onup = (e: PointerEvent): void => {
		const from = this.#pressed;
		this.#pressed = null;
		const image = this.#stage?.image;
		if (!image || !this.onpick || from === null) return;
		if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > PRESS_SLOP_PX) return;
		const { x, y } = this.#place(image, e);
		this.#point(x, y);
		this.pick(this.pointed && { key: this.pointed.key, row: this.pointed.row });
	};

	/** Point at the label at (`x`, `y`) of the picture's element, or at none. */
	#point(x: number, y: number): void {
		const image = this.#stage?.image;
		if (!image) return;
		const [ix, iy] = [(x - image.panX) / image.scale, (y - image.panY) / image.scale];
		for (const { layer, set } of this.#slots) {
			const row = layer.getAnnotationAtPoint(ix, iy);
			if (row === null) continue;
			const corners = layer.cornersOf(row);
			const xs = corners.filter((_, i) => i % 2 === 0).map((v) => v * image.scale + image.panX);
			const ys = corners.filter((_, i) => i % 2 === 1).map((v) => v * image.scale + image.panY);
			const mark = {
				left: Math.min(...xs),
				top: Math.min(...ys),
				right: Math.max(...xs),
				bottom: Math.max(...ys),
			};
			this.pointed = { key: set.key, row, x, y, mark };
			this.light(this.pointed);
			return;
		}
		this.#onleave();
	}

	#onleave = (): void => {
		if (this.pointed === null) return;
		this.pointed = null;
		this.light(null);
	};
}
