/**
 * What is written on a graph's canvas (`./gpu-graph.svelte`), handed to its text layer in the order it is drawn: the
 * relationships' names, under the nodes; the icon of its type in each node large enough for one; and the nodes' names.
 * Which names, and where each stands, is `./graph-names.ts`'s to say.
 */
import { inkOn } from '@workbench/gpu/categorical';
import type { Drawn, TextLayer } from '@workbench/gpu/text/text-layer';
import { themeRgba } from '@workbench/gpu/theme-colours';
import { EDGE, NODE, type Look } from './graph-look.ts';
import {
	EDGE_NAMES_FROM,
	EDGE_PX,
	graphNames,
	ICON_FROM,
	NAME_PX,
	type GraphOnCanvas,
	type NodeName,
} from './graph-names.ts';
import { TYPE_ICONS, type TypeIconName } from './type-icons.ts';

/** The most icons drawn. */
export const ICONS = 400;
/** The sizes icons are rasterised at: a node takes the nearest, so a zoom makes a few rasters and not one a step. */
const ICON_SIZES = [9, 11, 13, 16, 20, 25];
/** The zoom, in fits, from which a node that relates to nothing is named where there is room. */
const ALONE_NAMED_FROM = 2.5;

export interface GraphWriting {
	/** The nodes and edges where they are drawn. */
	on: GraphOnCanvas;
	/** Device pixels to a CSS pixel, and the zoom, in fits. */
	ratio: number;
	zoom: number;
	look: Look;
	/** The nodes best connected first, with each one's degree. */
	ranked: readonly number[];
	degree: ArrayLike<number>;
	/** The edges plain enough to be named at rest, the plainest first (`namedAtRest`). */
	plain: readonly number[];
	/** What each node and each edge is called, an edge that has no name of its own by none. */
	names: readonly string[];
	relations: readonly string[];
	/** Each node's icon where its type has one, null where none has, and its hue, three bytes. */
	icons: readonly (TypeIconName | undefined)[] | null;
	rgb: Uint8Array;
}

/** Write it on `layer`; what was written. */
export function writeGraph(
	layer: TextLayer,
	graph: GraphWriting,
): { relations: string[]; icons: number; names: NodeName[] } {
	const { on, look, ranked, degree, zoom } = graph;
	const alone = zoom >= ALONE_NAMED_FROM || on.edges.length === 0;
	const drawnAs = (as: number): number[] =>
		Array.from(look.edges, (_, e) => e).filter((e) => look.edges[e] === as);
	const { nodes: names, edges: relations } = graphNames(on, {
		named: look.named,
		beside: look.beside,
		ranked: alone ? ranked : ranked.filter((i) => degree[i]! > 0),
		open: (i) => look.nodes[i] !== NODE.dimmed,
		name: (i) => graph.names[i] ?? '',
		lit: drawnAs(EDGE.lit),
		others: zoom >= EDGE_NAMES_FROM ? graph.plain.filter((e) => look.edges[e] === EDGE.normal) : [],
		relation: (e) => graph.relations[e] ?? '',
		measure: (words, px) => layer.measure(words, px),
	});
	const icons = iconsOf(graph);
	const page = themeRgba('--card', '#000000');
	const ink = themeRgba('--foreground', '#888888');
	const quiet = themeRgba('--muted-foreground', '#888888');
	layer.set(
		[
			...relations.map(({ x, y, text, turn, edge }): Drawn => ({
				x,
				y,
				what: { text },
				px: EDGE_PX,
				ink: look.edges[edge] === EDGE.lit ? ink : quiet,
				halo: page,
				turn,
			})),
			...icons,
			...names.map(({ x, y, text, leads }): Drawn => ({
				x,
				y,
				what: { text },
				px: NAME_PX,
				ink: leads ? ink : quiet,
				halo: page,
			})),
		],
		graph.ratio,
	);
	return { relations: relations.map(({ text }) => text), icons: icons.length, names };
}

/** The icons of the nodes on the canvas that are large enough for one, at most `ICONS`. */
function iconsOf({ on, look, icons, rgb }: GraphWriting): Drawn[] {
	if (icons === null) return [];
	const drawn: Drawn[] = [];
	for (let i = 0; i < on.x.length && drawn.length < ICONS; i++) {
		const [x, y, across] = [on.x[i]!, on.y[i]!, on.diameter[i]!];
		if (across < ICON_FROM) continue;
		if (x < -across || y < -across || x > on.width + across || y > on.height + across) continue;
		const icon = icons[i];
		if (icon === undefined) continue;
		const over = inkOn({ r: rgb[i * 3]!, g: rgb[i * 3 + 1]!, b: rgb[i * 3 + 2]! });
		drawn.push({
			x,
			y,
			what: { icon, paths: TYPE_ICONS[icon] },
			px: ICON_SIZES.findLast((px) => px <= across * 0.62) ?? ICON_SIZES[0]!,
			ink: [over.r / 255, over.g / 255, over.b / 255, look.nodes[i] === NODE.dimmed ? 0.35 : 0.95],
		});
	}
	return drawn;
}
