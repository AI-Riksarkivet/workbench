/**
 * How near a neighbour is, as the Neighbours tab draws and says it. Each neighbour carries the distance Lance answered,
 * whose scale is its metric's (`viewer.services.neighbours`): cosine runs from 0 to 2, so a bar means the same in every
 * list; a squared Euclidean distance and a dot product have no far end, so there a bar only compares the neighbours
 * listed, and the words say so.
 */

/** The nearest and the farthest distance listed. */
export interface Listed {
	nearest: number;
	farthest: number;
}

const share = (part: number, whole: number): number =>
	whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 1;

/** How full the bar of a neighbour at `distance` is, 0 to 1: the fuller, the nearer. */
export function nearness(metric: string | null, distance: number, listed: Listed): number {
	if (metric === 'cosine') return share(1 - distance, 1);
	const from = metric === 'l2' ? 0 : listed.nearest;
	return share(listed.farthest - distance, listed.farthest - from);
}

/** A distance as a list shows it: to a thousandth, or whole where it is large. */
export function distanceText(distance: number): string {
	return Math.abs(distance) < 100
		? distance.toFixed(3).replace(/^-(0\.000)$/, '$1')
		: Math.round(distance).toLocaleString();
}

const SCALES: Readonly<Record<string, { name: string; means: string }>> = {
	cosine: {
		name: 'Cosine distance',
		means:
			'0 points the same way, 1 is unrelated, 2 points the opposite way. A full bar is 0, an empty one 1 or more.',
	},
	l2: {
		name: 'Squared Euclidean distance',
		means:
			'0 is the same vector, and there is no far end. A bar compares the neighbours listed here only: the farthest is empty.',
	},
	dot: {
		name: '1 less the dot product',
		means:
			'The smaller the nearer, and it may fall below 0. A bar compares the neighbours listed here only: the nearest is full, the farthest empty.',
	},
};

/** What the numbers of a list are, and what they and their bars mean; an unknown metric is named and nothing claimed. */
export function scaleOf(metric: string | null): { name: string; means: string } {
	return (
		SCALES[metric ?? ''] ?? {
			name: `Distance (${metric ?? 'unnamed'})`,
			means:
				'The smaller the nearer. A bar compares the neighbours listed here only: the nearest is full, the farthest empty.',
		}
	);
}
