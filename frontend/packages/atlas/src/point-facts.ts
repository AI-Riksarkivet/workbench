/** What the points themselves say of one of them, for the card beside the pointer. */
import type { GroupName } from './atlas-names.ts';
import type { Points } from './points.ts';

export interface PointFacts {
	/** The cluster it lies in, by its name; null where the points are in none. */
	cluster: string | null;
	/** Its value in each channel that has one, by the channel's name on screen. */
	channels: { name: string; value: string }[];
}

export function pointFacts(
	points: Points,
	index: number,
	names: ReadonlyMap<number, GroupName>,
	channelName: (name: string) => string,
): PointFacts {
	return {
		cluster: clusterOf(points.cluster?.[index], names),
		channels: Object.entries(points.channels ?? {}).flatMap(([name, { codes, labels }]) => {
			const value = labels[codes[index] ?? -1] ?? '';
			return value === '' ? [] : [{ name: channelName(name), value }];
		}),
	};
}

function clusterOf(id: number | undefined, names: ReadonlyMap<number, GroupName>): string | null {
	if (id === undefined) return null;
	if (id < 0) return 'Unclustered';
	const { text, number } = names.get(id) ?? { text: `#${id}`, number: null };
	return text.startsWith('#') ? `Cluster ${text}` : number ? `${text} ${number}` : text;
}
