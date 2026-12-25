/**
 * The published labels drawn over the Player's picture or a film's frames, by the labeling canvas's own layer of shapes
 * (`#lib/labels/AnnotationLayer.ts`) on the shared image stage: a layer for each publish shown, made when the first is.
 * They are only read: no tool, no handle and no selection. A film's tracks and the shapes pinned to a frame are drawn at
 * the frame presented (`at`).
 */
import { untrack } from 'svelte';
import type { ImageStageContext, ViewportBounds } from '#lib/media/image/ImageStage.svelte';
import {
	AnnotationLayer,
	CHIP_HEIGHT_PX,
	type AnnotationStyle,
	type NameChip,
} from '#lib/labels/AnnotationLayer.ts';
import type { MarkBox } from '#lib/gpu/pointer-card.ts';
import { chipWidth } from '#lib/labels/chip-width.ts';
import { UNCLASSED } from '#lib/labels/strip-lanes.ts';
import { nearestUnit, unitAt, type TimeBase } from '#lib/media/time/time-base.ts';
import type { DrawnLabels } from './drawn-labels.ts';

/** A label by its publish's table and its row there. */
export interface PointedLabel {
	table: string;
	row: number;
}

/** Nothing can be done to a published label here, so the one pointed at keeps its class's colour. */
const READ_ONLY: Partial<AnnotationStyle> = { pointed: 'own' };
/** The second of two publishes: no fill and a heavier line, so a shape of it is told from the first's in any colour. */
const OUTLINED: Partial<AnnotationStyle> = {
	...READ_ONLY,
	fillAlpha: 0,
	maskAlpha: 0.25,
	strokeWidth: 3,
	strokeAlpha: 0.95,
};

const wordOf = (css: string): number => Number.parseInt(css.slice(1), 16);

interface Slot {
	layer: AnnotationLayer;
	drawn: DrawnLabels;
	chips: NameChip[];
	/** What its chips say after the class: the publish, beside another's. */
	suffix: string;
}

export class LabelsOnPicture {
	/** What the pointer is on, where on the stage, and the box of what it is on there. */
	pointed = $state.raw<(PointedLabel & { x: number; y: number; mark: MarkBox }) | null>(null);
	/** The stage's view and size, which the chips and the card are placed by. */
	view = $state.raw({ zoom: 1, panX: 0, panY: 0, width: 0, height: 0 });
	/** The element the stage's wheel zooms on. */
	wheelTarget = $state.raw<HTMLElement | null>(null);
	#stage = $state.raw<ImageStageContext | null>(null);
	#slots = $state.raw<readonly Slot[]>([]);
	/** The film's frame shown, by its own time as presented or by the element's clock, anywhere in it. */
	#shows: (base: TimeBase) => number = () => 0;

	/** Every publish's name chips, the second's left out where they would lie over the first's. */
	readonly chips = $derived.by((): { table: string; chips: NameChip[] }[] => {
		const { zoom } = this.view;
		const taken: { x0: number; x1: number; y: number }[] = [];
		return this.#slots.map(({ drawn, chips, suffix }) => {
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
				table: drawn.publish.table,
				chips: suffix ? shown.map((chip) => ({ ...chip, text: chip.text + suffix })) : shown,
			};
		});
	});

	/** The stage is set up, its first picture drawn; what it answers puts the labels away with it. */
	attach(stage: ImageStageContext): () => void {
		this.#stage = stage;
		const target = stage.image.pointerTarget;
		this.wheelTarget = target;
		this.moved(stage.image.getViewportBounds());
		target.addEventListener('pointermove', this.#onmove);
		target.addEventListener('pointerleave', this.#onleave);
		target.addEventListener('pointerdown', this.#onleave);
		return () => {
			target.removeEventListener('pointermove', this.#onmove);
			target.removeEventListener('pointerleave', this.#onleave);
			target.removeEventListener('pointerdown', this.#onleave);
			for (const { layer } of this.#slots) layer.destroy();
			this.#slots = [];
			this.#stage = null;
			this.wheelTarget = null;
			this.pointed = null;
		};
	}

	/** Draw `all`, each class in its colour. Called in an effect: of its own state it depends on the stage alone, so a
	 *  stage set up later draws them. */
	draw(all: readonly DrawnLabels[], colours: ReadonlyMap<string, string>): void {
		const stage = this.#stage;
		if (stage !== null) untrack(() => this.#draw(stage, all, colours));
	}

	#draw(
		stage: ImageStageContext,
		all: readonly DrawnLabels[],
		colours: ReadonlyMap<string, string>,
	): void {
		const classes = new Map([
			['', { colour: wordOf(UNCLASSED) }],
			...[...colours].map(([name, css]) => [name, { colour: wordOf(css) }] as const),
		]);
		const kept = this.#slots;
		const slots = all.map((drawn, i): Slot => {
			const suffix = drawn.outlined ? ` · ${drawn.name}` : '';
			const was = kept[i];
			const layer = was?.drawn.outlined === drawn.outlined ? was.layer : this.#layer(stage, drawn);
			if (was !== undefined && was.layer !== layer) was.layer.destroy();
			if (was?.layer !== layer || was.drawn.table !== drawn.table) {
				layer.load(drawn.table);
				layer.setTracks(drawn.tracks, new Set(), drawn.pinned);
				layer.setLinks([...drawn.links]);
			}
			layer.setLayerConfig({ classes, column: 'label', layers: new Map() });
			return { layer, drawn, chips: was?.layer === layer ? was.chips : [], suffix };
		});
		for (const gone of kept.slice(all.length)) gone.layer.destroy();
		this.#slots = slots;
		this.pointed = null;
		this.#present();
		for (const { layer, suffix } of slots)
			layer.showChips(
				(chips) =>
					(this.#slots = this.#slots.map((one) => (one.layer === layer ? { ...one, chips } : one))),
				(text) => chipWidth(text + suffix),
			);
		void document.fonts.ready.then(() => {
			for (const { layer } of slots)
				if (this.#slots.some((one) => one.layer === layer)) layer.measureChipsAgain();
		});
	}

	#layer(stage: ImageStageContext, drawn: DrawnLabels): AnnotationLayer {
		const layer = new AnnotationLayer(stage.image, stage.picture, {
			style: drawn.outlined ? OUTLINED : READ_ONLY,
			paintAhead: false,
		});
		layer.meter = stage.meter;
		layer.meterName = drawn.outlined ? 'published labels, second' : 'published labels';
		layer.setViewport(stage.image.getViewportBounds());
		return layer;
	}

	/** The stage's view moved. */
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

	/** The film presented the frame whose own time is `seconds`. */
	presented(seconds: number): void {
		this.#shows = (base) => nearestUnit(seconds, base);
		this.#present();
	}

	/** The film's clock stands at `seconds`, before any frame of it was presented here. */
	at(seconds: number): void {
		this.#shows = (base) => unitAt(seconds, base);
		this.#present();
	}

	#present(): void {
		for (const { layer, drawn } of this.#slots)
			if (drawn.base !== null) layer.setTime(this.#shows(drawn.base));
		this.#pointAgain();
	}

	/** What is under a pointer that rests on a label is found again: the label moved from under it, or left the picture. */
	#pointAgain(): void {
		if (this.pointed !== null) this.#point(this.pointed.x, this.pointed.y);
	}

	/** Light up `label`, as the list beside the picture points at it, or nothing. */
	light(label: PointedLabel | null): void {
		for (const { layer, drawn } of this.#slots)
			layer.hover(label?.table === drawn.publish.table ? label.row : null);
	}

	#onmove = (e: PointerEvent): void => {
		const image = this.#stage?.image;
		if (!image || e.buttons !== 0) return;
		const box = image.pointerTarget.getBoundingClientRect();
		this.#point(e.clientX - box.left, e.clientY - box.top);
	};

	/** Point at the label at (`x`, `y`) of the stage, or at none. */
	#point(x: number, y: number): void {
		const image = this.#stage?.image;
		if (!image) return;
		const [ix, iy] = [(x - image.panX) / image.scale, (y - image.panY) / image.scale];
		for (const { layer, drawn } of this.#slots) {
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
			this.pointed = { table: drawn.publish.table, row, x, y, mark };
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
