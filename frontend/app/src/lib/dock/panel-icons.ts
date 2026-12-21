/**
 * Each dock panel's icon, which the sidebar's row of the panel shows and, collapsed to icons, is all it shows: so no two
 * panels share one. A plain table's Rows and Row are the Results and Player panels under their own names, and keep
 * their icons.
 */
import { LayoutList, ListTree, Map as MapIcon, MonitorPlay, Waypoints } from '@lucide/svelte';
import type { IconComponent } from '#lib/shell/nav-config.ts';
import type { PanelId } from './layout.ts';

export const PANEL_ICONS: Readonly<Record<PanelId, IconComponent>> = {
	results: LayoutList,
	player: MonitorPlay,
	atlas: MapIcon,
	graph: Waypoints,
	tree: ListTree,
};
