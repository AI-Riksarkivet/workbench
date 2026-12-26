<script lang="ts">
	// One image unit on the labeling canvas: the shared still viewer (`@workbench/image`) shows the picture, fits,
	// zooms and pans it; this adds the annotation layer over it (the Arrow shapes and the interaction tools), then
	// the annotations, then the controller attached to both. Remounted per unit by the shell's `{#key}`.
	import { onDestroy } from 'svelte';
	import { readLayer } from '#lib/api/annotations.api.ts';
	import { perfOpen } from '@workbench/gpu/perf';
	import {
		AnnotationLayer,
		ImageStage,
		NameChips,
		chipWidth,
		type ImageStageContext,
		type ImageView,
		type NameChip,
	} from '@workbench/image';
	import { tableFromArrays } from 'apache-arrow';
	import { InteractionManager, type EngineContext } from '@workbench/image/edit';
	import type { AnnotatorController } from './controller.svelte.ts';
	import { labelLook, styleOf } from './label-look.svelte.ts';
	import { nextTask } from '@workbench/gpu/next-task';

	let {
		imageUrl,
		annotationsUrl,
		controller,
		onload,
		onerror,
	}: {
		imageUrl: string;
		annotationsUrl: string;
		controller: AnnotatorController;
		onload?: (count: number) => void;
		/** A failure's words, and the door's status when the annotations read was refused. */
		onerror?: (message: string, status?: number) => void;
	} = $props();

	// The annotations read is awaited after the stage handed over, and can outlive this component: a stale
	// continuation must not attach the controller after its owner is gone. Checked after the await.
	const EMPTY = tableFromArrays({
		x: new Float32Array(0),
		y: new Float32Array(0),
		width: new Float32Array(0),
		height: new Float32Array(0),
	});
	let alive = true;
	/** The engine this viewer attached the controller to: a viewer mounted again (the page's layout changing) attaches
	 *  its own, and this one, destroyed after, must not take that away. */
	let attached: EngineContext | null = null;
	onDestroy(() => {
		alive = false;
		if (attached !== null && controller.ctx === attached) controller.detach();
	});

	let interaction: InteractionManager | undefined;
	let labelLayer: AnnotationLayer | undefined;
	/** Another replica's shapes while one is compared, under the item's own: drawn only, never hit or edited. */
	let ghost = $state<AnnotationLayer | undefined>(undefined);
	/** The item's own shapes' name chips, and the view they are placed by. */
	let chips = $state.raw<NameChip[]>([]);
	let view = $state({ zoom: 1, panX: 0, panY: 0 });
	let wheelTarget = $state<HTMLElement | null>(null);
	let stageImage: ImageView | undefined;

	/** A compared shape's colour, by how it stands against the item's own. */
	const GHOST: Record<string, number> = {
		theirs: 0xf59e0b,
		changed: 0xdb2777,
		same: 0x94a3b8,
	};

	// The compared version's shapes, each coloured by how it differs: one only it has, one placed or classed otherwise,
	// one alike. The item's own proposals are its own rows, already drawn.
	$effect(() => {
		const layer = ghost;
		const version = controller.compare;
		const diff = controller.compareDiff;
		if (!layer) return;
		const table = version?.table ?? null;
		if (table === null) {
			layer.load(EMPTY);
			layer.sync();
			return;
		}
		layer.clearDeleted();
		layer.load(table);
		layer.sync();
		const kinds = new Map<number, string>();
		// Only the shapes with a place on the picture: a region of time or a span has none here.
		for (const entry of diff) if (entry.theirs?.box) kinds.set(entry.theirs.index, entry.kind);
		for (let i = 0; i < table.numRows; i += 1) {
			const kind = kinds.get(i);
			if (kind === undefined) layer.setDeleted(i);
			else layer.setFieldOverride(i, 'status', kind);
		}
		layer.sync();
	});

	// The item's own shapes follow the person's look; the compared version's keep theirs, by which they are told apart.
	$effect(() => {
		const style = styleOf(labelLook.look);
		labelLayer?.setStyle(style);
	});

	/** Over the picture: the shapes, then the tools; a drag pans only while the pan tool is chosen. */
	function onready({ image, meter, picture }: ImageStageContext): () => void {
		const compared = new AnnotationLayer(image, picture, {
			colorFn: (kind) => GHOST[kind] ?? 0x94a3b8,
			style: { fillAlpha: 0, strokeWidth: 2.5, strokeAlpha: 0.95 },
			paintAhead: false,
		});
		compared.meter = meter;
		compared.meterName = 'compared';
		compared.setViewport(image.getViewportBounds());
		ghost = compared;
		const shapes = new AnnotationLayer(image, picture, { style: styleOf(labelLook.look) });
		shapes.meter = meter;
		shapes.opening = meter ? perfOpen(meter.name) : null;
		const im = new InteractionManager(image, picture, shapes);
		shapes.showChips((next) => (chips = next), chipWidth);
		// A chip measured before the page's font loaded was measured in the fallback's: chosen again in the font drawn.
		void document.fonts.ready.then(() => {
			if (labelLayer === shapes) shapes.measureChipsAgain();
		});
		wheelTarget = image.pointerTarget;
		stageImage = image;
		view = { zoom: image.scale, panX: image.panX, panY: image.panY };
		labelLayer = shapes;
		interaction = im;
		shapes.setViewport(image.getViewportBounds());
		const ctx: EngineContext = { image, shapes, interaction: im };
		// The still, for the magnetic tool's corner maps.
		im.setImageSource(image.imageElement);
		// A box is kept within the picture it is drawn on.
		im.frameOf = () => ({ width: image.imageWidth, height: image.imageHeight });
		if (!controller.mayRead) {
			controller.attachEngine(ctx);
			attached = ctx;
		}
		const read = () => void loadLayer(ctx);
		controller.readWork = read;
		read();
		return () => {
			if (controller.readWork === read) controller.readWork = null;
			im.destroy();
			shapes.destroy();
			compared.destroy();
			interaction = undefined;
			labelLayer = undefined;
			ghost = undefined;
			chips = [];
			wheelTarget = null;
			stageImage = undefined;
		};
	}

	async function loadLayer(ctx: EngineContext): Promise<void> {
		try {
			await controller.granted;
			if (!alive || labelLayer !== ctx.shapes) return;
			// With the readout on, the item's opening is timed from the table's bytes arriving, and its first frame waits
			// from then.
			const { meter, opening } = ctx.shapes;
			const loaded = await readLayer(
				annotationsUrl,
				undefined,
				opening
					? () => {
							opening.arrived();
							meter?.request();
						}
					: undefined,
			);
			if (!alive || labelLayer !== ctx.shapes) return;
			if (!loaded.ok) {
				// Left unattached: saving over annotations that could not be read would clobber them.
				onerror?.(loaded.detail, loaded.status);
				return;
			}
			const { table } = loaded.data;
			ctx.shapes.load(table);
			ctx.shapes.sync();
			// The panels take the rows in a task after the one that drew the shapes' first frame, so neither waits for the
			// other on an item of thousands.
			await nextTask();
			// A stage torn down meanwhile (and set up again) hands over another context, which reads its own rows.
			if (!alive || labelLayer !== ctx.shapes) return;
			controller.attach(ctx, loaded.data, annotationsUrl);
			attached = ctx;
			onload?.(table.numRows);
		} catch (e) {
			onerror?.(e instanceof Error ? e.message : String(e));
		}
	}
</script>

<ImageStage
	src={imageUrl}
	controls={false}
	perfName="labeling canvas"
	perfRebuilds
	canPan={() => interaction?.currentTool === 'pan'}
	{onready}
	onerror={(failure) => {
		// No device is the stage's own to say, beside its Try again: the item did not fail to load.
		if (failure.kind === 'load') onerror?.(failure.message);
	}}
	onviewport={(bounds) => {
		if (stageImage) view = { zoom: stageImage.scale, panX: stageImage.panX, panY: stageImage.panY };
		labelLayer?.setViewport(bounds);
		ghost?.setViewport(bounds);
		interaction?.updateHandles();
	}}
>
	<NameChips
		chips={labelLook.look.names ? chips : []}
		zoom={view.zoom}
		panX={view.panX}
		panY={view.panY}
		interactive={controller.activeTool === 'select'}
		selected={(row) => controller.selectedIndex === row || controller.selectedSet.has(row)}
		{wheelTarget}
		onpick={(row) => interaction?.pick(row)}
	/>
</ImageStage>
