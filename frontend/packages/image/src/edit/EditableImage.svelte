<script lang="ts">
	/**
	 * A picture whose labels are drawn and changed: the image stage, the layer its labels are drawn in, the tools over it,
	 * and the keys of both. The labels are the app's, which hands their table over again after each thing it is told of
	 * here: a shape drawn, changed, selected or to be removed. An app that needs more of the parts than this puts them
	 * together itself (the package's README).
	 */
	import { pressed } from '@workbench/keys';
	import { sameRow } from '@workbench/arrow/same-row';
	import type { Table } from 'apache-arrow';
	import { untrack, type ComponentProps } from 'svelte';
	import { AnnotationLayer, type NameChip } from '../labels/AnnotationLayer.ts';
	import { byClass } from '../labels/by-class.ts';
	import { chipWidth } from '../labels/chip-width.ts';
	import NameChips from '../labels/NameChips.svelte';
	import ImageStage, { type ImageStageContext } from '../stage/ImageStage.svelte';
	import { DRAW_KEYS, SELECTED_KEYS } from './edit-keys.ts';
	import { leastSide } from './interaction/geometry.ts';
	import { InteractionManager } from './interaction/InteractionManager.ts';
	import type { CommitShape, GeometryUpdate } from './interaction/types.ts';
	import type { Tool } from './types.ts';

	type Taken = 'canPan' | 'current' | 'frames' | 'keyboard' | 'onkey' | 'saysFailure' | 'video';

	let {
		table,
		colours,
		tool = 'select',
		selected = null,
		ondraw,
		onchange,
		onselect,
		onremove,
		onrefuse,
		onready,
		onviewport,
		loading = $bindable(true),
		children,
		...stage
	}: Omit<ComponentProps<typeof ImageStage>, Taken> & {
		/** The labels, a row each (the README says which columns are read). */
		table: Table;
		/** Each class's colour, `#rrggbb`; the empty name's is that of a label with no class. */
		colours: ReadonlyMap<string, string>;
		/** What a press on the picture does. Not the lasso: it selects several, and one label is selected here. */
		tool?: Exclude<Tool, 'lasso'>;
		/** The row of the label selected, which has its handles; `onselect` asks for another, which the app may leave. */
		selected?: number | null;
		/** A shape was drawn: the app's to keep, or not. */
		ondraw: (shape: CommitShape) => void;
		/** The label of `row` was moved or given another shape. */
		onchange: (row: number, to: GeometryUpdate) => void;
		/** A label was pressed, or null for a press beside them all. */
		onselect: (row: number | null) => void;
		/** The selected label's key to remove it was pressed; without this there is none. */
		onremove?: (row: number) => void;
		/** A shape was not taken, and why, in words for the reader. */
		onrefuse?: (why: string) => void;
	} = $props();

	/** The stage, while it stands, and whether it draws the picture asked for: the labels are that one's, and over no
	 *  other. */
	let stand = $state.raw<ImageStageContext | null>(null);
	let current = $state(false);
	let over = $state.raw<{ shapes: AnnotationLayer; tools: InteractionManager } | null>(null);
	let away: (() => void) | null = null;
	/** Whether a label is being moved or resized now. */
	let held = $state(false);
	/** The table drawn now. */
	let drawn: Table | null = null;
	/** Whether the tools are being given the app's selection. */
	let told = false;
	let chips = $state.raw<NameChip[]>([]);
	let view = $state.raw({ zoom: 1, panX: 0, panY: 0 });

	function edit({ image, picture, meter }: ImageStageContext): () => void {
		const shapes = new AnnotationLayer(image, picture);
		shapes.meter = meter;
		const tools = new InteractionManager(image, picture, shapes);
		tools.setImageSource(image.imageElement);
		// A shape is kept within the picture.
		tools.frameOf = () => ({ width: image.imageWidth, height: image.imageHeight });
		tools.onCommit = (shape) => {
			if (shape.type === 'rect' && Math.min(shape.width, shape.height) < leastSide(image.zoom))
				onrefuse?.('Too small for a box: drag from one of its corners to the one across.');
			else ondraw(shape);
		};
		// A shape being drawn is no row's, and its release beside the picture is not told here.
		tools.onGestureStart = () => (held = !drawing);
		tools.onGestureEnd = () => (held = false);
		tools.onChange = (row, to) => {
			// The row held may be another's by now, or no one's, in a table that came meanwhile.
			if (drawn === table || (drawn !== null && sameRow(drawn, table, row))) onchange(row, to);
		};
		tools.onSelect = (row) => {
			if (told) return;
			onselect(row);
			followSelected(tools);
		};
		tools.onRefuse = (why) => onrefuse?.(why);
		shapes.showChips((next) => (chips = next), chipWidth);
		let open = true;
		void document.fonts.ready.then(() => {
			if (open) shapes.measureChipsAgain();
		});
		held = false;
		drawn = null;
		over = { shapes, tools };
		moved();
		return () => {
			if (!open) return;
			open = false;
			over = null;
			chips = [];
			tools.destroy();
			shapes.destroy();
		};
	}
	$effect(() => {
		const on = stand;
		if (on === null || !current) return;
		away = untrack(() => edit(on));
		return away;
	});

	/** The labels and the handles follow the picture's view. */
	function moved(): void {
		if (stand === null || over === null) return;
		const { image } = stand;
		view = { zoom: image.scale, panX: image.panX, panY: image.panY };
		over.shapes.setViewport(image.getViewportBounds());
		over.tools.updateHandles();
	}

	$effect(() => over?.shapes.setLayerConfig(byClass(colours)));
	$effect(() => {
		// The hand keeps what it holds: a table that comes during a drag is drawn once it is let go.
		if (over === null || held || table === drawn) return;
		drawn = table;
		// A change is drawn over the row it was made on until the table that holds it is here.
		over.shapes.clearOverrides();
		over.shapes.load(table);
		over.shapes.sync();
		over.tools.refreshEditor();
	});
	const drawing = $derived(tool !== 'select' && tool !== 'pan');
	$effect(() => {
		over?.tools.setTool(tool);
		// While a shape is drawn the one selected has no handles, which would take the press that begins it.
		over?.tools.setEditMode(!drawing);
		over?.tools.refreshEditor();
	});
	/** The label selected is the app's to say: the tools are given back its word where theirs is another, which the app is
	 *  not told, since it is its own. */
	function followSelected(tools: InteractionManager): void {
		const now = [...tools.getSelectedSet()];
		if (now.length < 2 && (now[0] ?? null) === selected) return;
		told = true;
		tools.select(selected);
		told = false;
	}
	$effect(() => {
		if (over !== null && !held) followSelected(over.tools);
	});

	function onkey(e: KeyboardEvent): void {
		if (over === null) return;
		if (drawing) {
			if (Object.values(DRAW_KEYS).some((key) => pressed(e, key))) over.tools.handleKeyDown(e.key);
		} else if (selected !== null && onremove && pressed(e, SELECTED_KEYS.remove))
			onremove(selected);
	}
</script>

<ImageStage
	{...stage}
	bind:loading
	bind:current
	saysFailure
	keyboard
	{onkey}
	canPan={() => tool === 'pan'}
	onready={(context) => {
		stand = context;
		const done = onready?.(context);
		return () => {
			done?.();
			// The stage goes now, and an effect would let go of it only later.
			away?.();
			stand = null;
		};
	}}
	onviewport={(bounds) => {
		moved();
		onviewport?.(bounds);
	}}
>
	<NameChips
		{chips}
		{...view}
		interactive={tool === 'select'}
		selected={(row) => row === selected}
		wheelTarget={stand?.image.pointerTarget ?? null}
		onpick={(row) => over?.tools.pick(row)}
	/>
	{@render children?.()}
</ImageStage>
