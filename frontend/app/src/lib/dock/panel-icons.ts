/**
 * Each dock panel's icon, which the sidebar's row of the panel shows and, collapsed to icons, is all it shows: so no two
 * panels share one. A plain table's Rows is the Results panel under its own name, and keeps its icon.
 */
import {
	Blend,
	ChartScatter,
	LayoutList,
	ListTree,
	RectangleEllipsis,
	SquarePlay,
	SquareTerminal,
	Table2,
	Timer,
	Waypoints,
} from '@lucide/svelte';
import type { IconComponent } from '#lib/shell/nav-config.ts';
import type { PanelId } from './layout.ts';

export const PANEL_ICONS: Readonly<Record<PanelId, IconComponent>> = {
	results: LayoutList,
	atlas: ChartScatter,
	graph: Waypoints,
	tree: ListTree,
	player: SquarePlay,
	row: RectangleEllipsis,
	neighbours: Blend,
	query: SquareTerminal,
	schema: Table2,
	reads: Timer,
};
