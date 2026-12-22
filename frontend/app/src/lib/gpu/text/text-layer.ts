/**
 * Names and icons drawn on a canvas's own pass (the graph's entities and relationships, the atlas's clusters): a list
 * of quads written whole whenever what they say or where they stand changes, each sampled from the canvas's raster
 * texture (`text-atlas.ts`). Where a name may stand is `placement.ts`'s, by the canvas; this draws what it is given.
 */
import { vertexBufferFor, writeBytes, type VertexBuffer } from '#lib/gpu/core/buffers.ts';
import { pipelinesOf } from '#lib/gpu/core/pipelines.ts';
import { d, type RenderPipeline } from '#lib/gpu/core/shaders.ts';
import type { RenderPass, SurfaceGpu } from '#lib/gpu/core/surface.ts';
import { TextAtlas, type Raster } from './text-atlas.ts';
import { program, TEXT_STRIDE, textInstances, textLayout } from './text.pipeline.ts';

type Rgba = readonly [number, number, number, number];

/** One text or icon to draw, its middle in CSS px from the canvas's top left. */
export interface Drawn {
	x: number;
	y: number;
	/** A text, or an icon by its name and paths. */
	what: { text: string } | { icon: string; paths: readonly string[] };
	/** The text's size, or the icon's width, CSS px. */
	px: number;
	ink: Rgba;
	/** The colour of the border around it; none for an icon on its own mark. */
	halo?: Rgba;
	/** The direction it reads in, as a unit vector; level when absent, and then kept on whole device pixels. */
	turn?: readonly [number, number];
}

const LEVEL = [1, 0] as const;
const NO_HALO: Rgba = [0, 0, 0, 0];

export class TextLayer {
	readonly #gpu: SurfaceGpu;
	readonly #atlas: TextAtlas;
	readonly #pipeline: RenderPipeline;
	#instances: VertexBuffer<typeof textInstances> | null = null;
	#count = 0;
	#gone = false;

	/** `loaded` is told once the page's own face has arrived, when what is drawn must be set again. */
	constructor(gpu: SurfaceGpu, ratio: number, loaded: () => void) {
		this.#gpu = gpu;
		const face = getComputedStyle(document.body).fontFamily || 'sans-serif';
		this.#atlas = new TextAtlas(gpu.root, ratio, face);
		this.#pipeline = pipelinesOf(gpu, program).with(
			gpu.root.createBindGroup(textLayout, {
				view: gpu.view,
				rasters: this.#atlas.texture.createView(d.texture2d(d.f32)),
				smp: gpu.root.createSampler({ magFilter: 'linear', minFilter: 'linear' }),
			}),
		);
		if (!document.fonts.check(`12px ${face}`))
			void document.fonts.load(`12px ${face}`).then(() => {
				if (this.#gone) return;
				this.#atlas.faceLoaded();
				loaded();
			});
	}

	/** The canvas's ratio changed: every raster is made again at it. */
	rescale(ratio: number): void {
		this.#atlas.reset(ratio);
	}

	measure(text: string, px: number): { width: number; height: number } {
		return this.#atlas.measure(text, px);
	}

	/** Draw `list` from now on, in its order, at `ratio` device px to a CSS px. */
	set(list: readonly Drawn[], ratio: number): void {
		const rasters = this.#rastersOf(list);
		const bytes = new ArrayBuffer(list.length * TEXT_STRIDE);
		const floats = new Float32Array(bytes);
		const colours = new Uint8Array(bytes);
		const n = list.length;
		list.forEach((drawn, i) => {
			const raster = rasters[i];
			// None could be made of it: an empty quad, so the others keep their places in the list.
			if (!raster) return;
			const { x, y, ink, halo = NO_HALO, turn } = drawn;
			const [halfW, halfH] = [raster.width / 2, raster.height / 2];
			// A level text's texels are the canvas's own pixels, so it is as sharp as the page's.
			const onPixel = (v: number, half: number): number =>
				turn ? v * ratio : Math.round(v * ratio - half) + half;
			const [dx, dy] = turn ?? LEVEL;
			floats.set(
				[
					onPixel(x, halfW),
					onPixel(y, halfH),
					halfW,
					halfH,
					dx,
					dy,
					raster.x,
					raster.y,
					raster.x + raster.width,
					raster.y + raster.height,
				],
				(i * TEXT_STRIDE) / 4,
			);
			for (let c = 0; c < 4; c++) {
				colours[i * TEXT_STRIDE + 40 + c] = Math.round(ink[c]! * 255);
				colours[i * TEXT_STRIDE + 44 + c] = Math.round(halo[c]! * 255);
			}
		});
		this.#count = n;
		if (n === 0) return;
		this.#instances = vertexBufferFor(textInstances, this.#instances, n, (schema) =>
			this.#gpu.root.createBuffer(schema).$usage('vertex'),
		);
		writeBytes(this.#gpu.root, this.#instances, colours);
	}

	/** Each one's raster; where the texture is full it is emptied once and the list's own are made again. */
	#rastersOf(list: readonly Drawn[]): (Raster | null)[] {
		const make = ({ what, px }: Drawn): Raster | null =>
			'text' in what
				? this.#atlas.text(what.text, px)
				: this.#atlas.icon(what.icon, what.paths, px);
		const made = list.map(make);
		if (!made.includes(null)) return made;
		this.#atlas.reset();
		return list.map(make);
	}

	get count(): number {
		return this.#count;
	}

	/** Draw `n` of them from `from` into `pass`; all of them by default. */
	draw(pass: RenderPass, from = 0, n = this.#count - from): void {
		if (n <= 0 || !this.#instances) return;
		this.#pipeline.with(textInstances, this.#instances).with(pass).draw(6, n, 0, from);
	}

	destroy(): void {
		this.#gone = true;
		this.#instances?.destroy();
		this.#instances = null;
		this.#count = 0;
		this.#atlas.destroy();
	}
}
