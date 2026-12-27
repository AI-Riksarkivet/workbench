/** What the points themselves say of one of them, for the card beside the pointer. */
import { saidOf, type GroupName } from './atlas-names.ts';
import type { ColorBy } from './atlas-state.svelte.ts';
import type { Points } from './points.ts';

export interface PointFacts {
	/** The group it lies in, by its name: its topic where the points have topics and are not coloured by their clusters, else
	 *  its cluster; null where it is in none. */
	group: string | null;
	/** Whether that group is what its colour tells. */
	coloured: boolean;
	/** Its value in each other channel that has one, by the channel's name on screen. */
	channels: { name: string; value: string }[];
}

export function pointFacts(
	points: Points,
	index: number,
	{
		names,
		colouredBy,
		channelName,
	}: {
		/** What each cluster is called. */
		names: ReadonlyMap<number, GroupName>;
		colouredBy: ColorBy;
		channelName: (name: string) => string;
	},
): PointFacts {
	const topics = points.topics ?? [];
	const valueOf = (name: string): string => {
		const channel = points.channels?.[name];
		return channel?.labels[channel.codes[index] ?? -1] ?? '';
	};
	const topic = topics.includes(colouredBy) ? colouredBy : topics[0];
	const about = colouredBy === 'cluster' ? undefined : topic;
	const cluster = clusterOf(points.cluster?.[index], names);
	return {
		// Of points that have topics, lying in no cluster says nothing.
		group:
			about !== undefined
				? valueOf(about) || null
				: (cluster ?? (points.cluster && !topic ? 'Unclustered' : null)),
		coloured: colouredBy === (about ?? 'cluster'),
		channels: Object.keys(points.channels ?? {})
			.filter((name) => name !== about && valueOf(name) !== '')
			.map((name) => ({ name: channelName(name), value: valueOf(name) })),
	};
}

/** The cluster `id` as a line of its own says it. */
function clusterOf(id: number | undefined, names: ReadonlyMap<number, GroupName>): string | null {
	if (id === undefined || id < 0) return null;
	const said = saidOf(names.get(id) ?? { text: `#${id}`, number: null });
	return said.startsWith('cluster #') ? `C${said.slice(1)}` : said;
}
