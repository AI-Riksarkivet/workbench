/**
 * What a dataset can show beyond its rows, as the gallery marks it: its atlas and the capabilities its descriptor
 * declares and its tables hold, each with its icon and its name.
 */
import { Captions, Images, Layers, Users } from '@lucide/svelte';
import { PANEL_ICONS } from '#lib/dock/panel-icons.ts';
import type { IconComponent } from '#lib/shell/nav-config.ts';
import type { Facts } from './gallery.ts';

export interface View {
	key: string;
	name: string;
	icon: IconComponent;
}

const CAPABILITIES: Record<string, Omit<View, 'key'>> = {
	graph: { name: 'Knowledge graph', icon: PANEL_ICONS.graph },
	topics: { name: 'Topic tree', icon: PANEL_ICONS.tree },
	frames: { name: 'Frames', icon: Images },
	alignments: { name: 'Transcript timed word by word', icon: Captions },
	diarization: { name: 'Speakers', icon: Users },
};

/** A capability this list has no words for, by its own name in sentence case. */
const inWords = (capability: string): string => {
	const words = capability.replaceAll('_', ' ');
	return words.charAt(0).toUpperCase() + words.slice(1);
};

export function viewsOf(facts: Facts): View[] {
	const atlas: View[] = facts.shown?.atlas
		? [{ key: 'atlas', name: 'Atlas', icon: PANEL_ICONS.atlas }]
		: [];
	return [
		...atlas,
		// A descriptor names its capabilities freely: one it calls "atlas" is the atlas above.
		...facts.capabilities
			.filter((key) => key !== 'atlas')
			.map((key) => ({
				key,
				...(CAPABILITIES[key] ?? { name: inWords(key), icon: Layers }),
			})),
	];
}
