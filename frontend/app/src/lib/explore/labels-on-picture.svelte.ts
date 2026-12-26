/**
 * The published labels drawn over the Player's picture or a film's frames (`ImageLabels`, `@workbench/image`), a set of
 * them for each publish shown. A film's tracks and the shapes pinned to a frame are drawn at the frame presented.
 */
import { ImageLabels, type AnnotationStyle, type LabelSet } from '@workbench/image';
import { UNCLASSED } from '#lib/labels/strip-lanes.ts';
import { nearestUnit, unitAt, type TimeBase } from '@workbench/timeline/time-base';
import type { DrawnLabels } from './drawn-labels.ts';

/** A label by its publish's table and its row there. */
export interface PointedLabel {
	table: string;
	row: number;
}

/** The second of two publishes: no fill and a heavier line, so a shape of it is told from the first's in any colour. */
const OUTLINED: Partial<AnnotationStyle> = {
	fillAlpha: 0,
	maskAlpha: 0.25,
	strokeWidth: 3,
	strokeAlpha: 0.95,
};

const setOf = (drawn: DrawnLabels): LabelSet => ({
	key: drawn.publish.table,
	table: drawn.table,
	colours: new Map([['', UNCLASSED], ...drawn.colours]),
	...(drawn.outlined && { style: OUTLINED }),
	suffix: drawn.outlined ? ` · ${drawn.name}` : '',
	tracks: drawn.tracks,
	pinned: drawn.pinned,
	links: drawn.links,
	perfName: drawn.outlined ? 'published labels, second' : 'published labels',
});

export class LabelsOnPicture {
	readonly labels = new ImageLabels();
	/** What each publish's times are counted in. */
	#bases = new Map<string, TimeBase | null>();

	/** Draw `all`, each class in its colour. */
	draw(all: readonly DrawnLabels[]): void {
		this.#bases = new Map(all.map((drawn) => [drawn.publish.table, drawn.base]));
		this.labels.draw(all.map(setOf));
	}

	/** The film presented the frame whose own time is `seconds`. */
	presented(seconds: number): void {
		this.#show((base) => nearestUnit(seconds, base));
	}

	/** The film's clock stands at `seconds`, anywhere in a frame, before any was presented here. */
	at(seconds: number): void {
		this.#show((base) => unitAt(seconds, base));
	}

	#show(unitIn: (base: TimeBase) => number): void {
		this.labels.show((key) => {
			const base = this.#bases.get(key) ?? null;
			return base && unitIn(base);
		});
	}

	/** Light up `label`, as the list beside the picture points at it, or nothing. */
	light(label: PointedLabel | null): void {
		this.labels.light(label && { key: label.table, row: label.row });
	}
}
