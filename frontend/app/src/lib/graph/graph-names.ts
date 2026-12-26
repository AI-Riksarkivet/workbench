/**
 * What a graph writes on its canvas at a camera, and where, the pure part (`./gpu-graph.svelte` draws it): the names of
 * its nodes, the hovered and the selected one's first, then the best connected ones', then their neighbours', then the
 * others' as far as they find room; and the relationships' names along their edges, a lit edge's and, once the reader has
 * zoomed in, the others'. No name covers another, and only the first two kinds, by which the picture is read, are ever
 * written over one of the first or over a node that carries its type's icon. A relationship's name lies under the nodes,
 * so it stands only where none hides any of it.
 */
import type { Box } from '@workbench/gpu/over-canvas';
import {
	BORDER_ROOM,
	LabelPlacer,
	type LabelAsk,
	type LabelMark,
} from '@workbench/gpu/text/placement';

/** The most node names, and the most relationship names, drawn at once. */
export const NODE_NAMES = 160;
export const EDGE_NAMES = 60;
/** The best connected nodes are named even where other nodes lie on every side of them: they are what the picture is
 *  read by. */
const HUBS = 6;
/** The text sizes, CSS px. */
export const NAME_PX = 12;
export const EDGE_PX = 10.5;
/** The smallest node that carries its type's icon, CSS px across. */
export const ICON_FROM = 15;
/** The zoom, in fits, from which an edge that is not lit carries its name. */
export const EDGE_NAMES_FROM = 1.6;
/** Where on its line a lit edge's name is tried after the middle, in shares of the way it can go to either side, and how
 *  far from both nodes it stays there, CSS px: clear of the arrowhead. */
const SLIDES = [-0.25, 0.25, -0.5, 0.5, -0.75, 0.75, -1, 1];
const SLID_CLEAR = 12;
/** The longest a name is drawn, in characters. */
const NAME_CHARS = 32;

/** A name as it is drawn. */
export const shortName = (name: string): string =>
	name.length <= NAME_CHARS ? name : `${name.slice(0, NAME_CHARS - 1).trimEnd()}…`;

/** The nodes and edges on the canvas, in CSS px from its top left. */
export interface GraphOnCanvas {
	width: number;
	height: number;
	x: ArrayLike<number>;
	y: ArrayLike<number>;
	/** Each node's drawn diameter. */
	diameter: ArrayLike<number>;
	/** Each edge's two nodes. */
	edges: ArrayLike<number>;
	/** What the page lays over the canvas (the legend, the zoom controls): no name stands behind one. */
	overlays?: readonly Box[];
}

export interface NodeName {
	node: number;
	text: string;
	/** Whether the picture is read by it: one always named, or one of the best connected. */
	leads: boolean;
	/** The name's middle. */
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface EdgeName extends Pick<NodeName, 'text' | 'x' | 'y'> {
	edge: number;
	/** The direction it reads in, never upside down. */
	turn: readonly [number, number];
}

export interface NamesAsked {
	/** The nodes always named, the first the most. */
	named: readonly number[];
	/** Their neighbours, named over a smaller node where they find no better side. */
	beside: readonly number[];
	/** The nodes named where there is room, best first. */
	ranked: readonly number[];
	/** Whether a node may be named at all: not one the legend or a hover dims. */
	open: (node: number) => boolean;
	name: (node: number) => string;
	/** The edges named anywhere along their line there is room, and those named at its middle. */
	lit: readonly number[];
	others: readonly number[];
	relation: (edge: number) => string;
	measure: (text: string, px: number) => { width: number; height: number };
}

/** The names drawn on `on`. */
export function graphNames(
	on: GraphOnCanvas,
	asked: NamesAsked,
): { nodes: NodeName[]; edges: EdgeName[] } {
	const marks: LabelMark[] = Array.from(on.x, (x, i) => ({
		x,
		y: on.y[i]!,
		radius: on.diameter[i]! / 2,
	}));
	const placer = new LabelPlacer(on, marks);
	for (const overlay of on.overlays ?? []) placer.hold(overlay);
	const head = new Set([...asked.named, ...asked.beside]);
	const askOf = (node: number, pinned: boolean): { node: number; text: string; ask: LabelAsk } => {
		const text = shortName(asked.name(node));
		return {
			node,
			text,
			ask: {
				x: on.x[node]!,
				y: on.y[node]!,
				...asked.measure(text, NAME_PX),
				gap: on.diameter[node]! / 2 + 2,
				pinned,
			},
		};
	};
	const place = (nodes: readonly number[], pinned: boolean, budget: number): NodeName[] => {
		// Measured only where it could be drawn: a name out of the canvas's reach is never set.
		const asks = nodes
			.filter((i) => {
				const reach = 200;
				const [x, y] = [on.x[i]!, on.y[i]!];
				return x > -reach && y > -reach && x < on.width + reach && y < on.height + reach;
			})
			.map((i) => askOf(i, pinned));
		return placer
			.place(
				asks.map((a) => a.ask),
				{ sides: ['below', 'right', 'left', 'above'], budget },
			)
			.map((p) => ({
				node: asks[p.ask]!.node,
				text: asks[p.ask]!.text,
				leads: pinned,
				x: p.left + p.width / 2,
				y: p.top + p.height / 2,
				width: p.width,
				height: p.height,
			}));
	};
	const open = asked.ranked.filter((i) => !head.has(i) && asked.open(i));
	const led = [...place(asked.named, true, NODE_NAMES), ...place(open.slice(0, HUBS), true, HUBS)];
	marks.forEach(({ x, y, radius }, i) => {
		if (radius * 2 >= ICON_FROM || asked.named.includes(i))
			placer.hold({ left: x - radius, top: y - radius, width: radius * 2, height: radius * 2 });
	});
	const beside = place(asked.beside, true, NODE_NAMES - led.length);
	const edges = placeEdges(on, asked, placer);
	const rest = place(open.slice(HUBS), false, NODE_NAMES - led.length - beside.length);
	return { nodes: [...led, ...beside, ...rest], edges };
}

function placeEdges(on: GraphOnCanvas, asked: NamesAsked, placer: LabelPlacer): EdgeName[] {
	const place = (edges: readonly number[], isLit: boolean, budget: number): EdgeName[] => {
		const asks = edges.flatMap((edge): (Omit<EdgeName, 'x' | 'y'> & { ask: LabelAsk })[] => {
			const text = shortName(asked.relation(edge));
			if (text === '') return [];
			const [a, b] = [on.edges[edge * 2]!, on.edges[edge * 2 + 1]!];
			const [ax, ay, bx, by] = [on.x[a]!, on.y[a]!, on.x[b]!, on.y[b]!];
			const length = Math.hypot(bx - ax, by - ay);
			const { width } = asked.measure(text, EDGE_PX);
			const [ra, rb] = [on.diameter[a]! / 2, on.diameter[b]! / 2];
			// The arrowhead and a little line either side stay visible, or the name says nothing of what it names; a lit
			// edge, whose line is told by its colour, is named down to its arrowhead.
			if (length - ra - rb < width + (isLit ? 10 : 26)) return [];
			const flip = bx < ax ? -1 : 1;
			const turn = [((bx - ax) / length) * flip, ((by - ay) / length) * flip] as const;
			// The middle of what is seen of the edge, between the two rims.
			const middle = (ra + (length - rb)) / 2 / length;
			const [x, y] = [ax + (bx - ax) * middle, ay + (by - ay) * middle];
			// A lit edge is read by its name, so where something lies by its middle the name stands further along it.
			const room = (length - ra - rb - width) / 2 - SLID_CLEAR;
			const others =
				isLit && room > 0
					? SLIDES.map((by) => [x + turn[0] * room * by, y + turn[1] * room * by] as const)
					: [];
			// Its letters alone: a node over the room round them hides none of the name.
			const letters = { width: width - 2 * BORDER_ROOM, height: EDGE_PX };
			return [{ edge, text, turn, ask: { x, y, ...letters, turn, gap: 0, others } }];
		});
		return placer
			.place(
				asks.map((a) => a.ask),
				{ sides: ['centre'], budget },
			)
			.map(({ ask, left, top, width, height }) => {
				const { edge, text, turn } = asks[ask]!;
				return { edge, text, x: left + width / 2, y: top + height / 2, turn };
			});
	};
	const lit = place(asked.lit, true, EDGE_NAMES);
	return [...lit, ...place(asked.others, false, EDGE_NAMES - lit.length)];
}
