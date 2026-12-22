/**
 * The density under the atlas's points: where they crowd, in the colours of the points that crowd there, as a wash and
 * contour lines. It is made from the scatter's own buffers on the GPU, over a square of data that holds the whole map,
 * and made again only when the points, their colours or their states change; a moved camera draws the same texture
 * elsewhere, one quad a frame, so its cost does not grow with the points. Close to the points it gives way to them
 * (`atlas-look.ts`). The pipelines are `atlas-density.pipeline.ts`.
 */
import type { VertexBuffer } from '#lib/gpu/core/buffers.ts';
import { pipelinesOf } from '#lib/gpu/core/pipelines.ts';
import { d, type RenderPipeline, type Uniform } from '#lib/gpu/core/shaders.ts';
import type { RenderPass, SurfaceGpu } from '#lib/gpu/core/surface.ts';
import {
	Blur,
	blurLayout,
	DENSITY_TEXELS,
	densityTexture,
	Field,
	program,
	shadeLayout,
	splatLayout,
} from './atlas-density.pipeline.ts';
import { colourLayout, positionLayout, stateLayout } from './atlas-points.pipeline.ts';
import type { ScatterUniforms } from './scatter-uniforms.ts';

/** The points as the scatter holds them, and the runs of them drawn. */
export interface DensityPoints {
	positions: VertexBuffer<typeof positionLayout>;
	colours: VertexBuffer<typeof colourLayout>;
	states: VertexBuffer<typeof stateLayout>;
	spans: readonly (readonly [number, number])[];
	count: number;
	box: { minX: number; minY: number; maxX: number; maxY: number };
}

/** The square of data around the points' box, wide enough that the blur ends inside it. */
const MARGIN = 1.24;
/** The crowding the first contour stands at, in the crowding of the same points spread evenly over the square. */
const START = 1.6;

/** The blur's width in texels for `count` points: narrower the more there are, as a density estimate's is, and never so
 *  narrow that a texel shows. */
const sigmaFor = (count: number): number =>
	Math.min(10, Math.max(2.6, DENSITY_TEXELS * 0.07 * count ** (-1 / 6)));

export class DensityLayer {
	readonly #gpu: SurfaceGpu;
	readonly #textures;
	readonly #field: Uniform<typeof Field>;
	readonly #blurs: readonly { uniform: Uniform<typeof Blur>; along: readonly [number, number] }[];
	readonly #splat: RenderPipeline;
	readonly #blur: readonly RenderPipeline[];
	readonly #shade: RenderPipeline;
	#place = { origin: d.vec2f(0, 0), side: 1, start: 1 };
	#made = false;

	constructor(gpu: SurfaceGpu, uniforms: Uniform<typeof ScatterUniforms>) {
		const { root } = gpu;
		this.#gpu = gpu;
		const { splat, blur, shade } = pipelinesOf(gpu, program);
		const [a, b] = [densityTexture(root), densityTexture(root)];
		this.#textures = [a, b] as const;
		this.#field = root.createUniform(Field);
		this.#blurs = [
			{ uniform: root.createUniform(Blur), along: [1, 0] },
			{ uniform: root.createUniform(Blur), along: [0, 1] },
		];
		this.#splat = splat.with(root.createBindGroup(splatLayout, { field: this.#field }));
		this.#blur = this.#blurs.map(({ uniform }, i) =>
			blur.with(
				root.createBindGroup(blurLayout, {
					blur: uniform,
					source: this.#textures[i]!.createView(d.texture2d(d.f32)),
				}),
			),
		);
		this.#shade = shade.with(
			root.createBindGroup(shadeLayout, {
				u: uniforms,
				view: gpu.view,
				field: this.#field,
				density: a.createView(d.texture2d(d.f32)),
				smp: root.createSampler({ magFilter: 'linear', minFilter: 'linear' }),
			}),
		);
	}

	/** Make the density of `points`. */
	make({ positions, colours, states, spans, count, box }: DensityPoints): void {
		const { root } = this.#gpu;
		const side = Math.max(box.maxX - box.minX, box.maxY - box.minY, 1e-9) * MARGIN;
		this.#place = {
			origin: d.vec2f((box.minX + box.maxX) / 2 - side / 2, (box.minY + box.maxY) / 2 - side / 2),
			side,
			start: (START * Math.max(1, count)) / DENSITY_TEXELS ** 2,
		};
		this.#field.write({ ...this.#place, opacity: 1 });
		const sigma = sigmaFor(Math.max(1, count));
		for (const { uniform, along } of this.#blurs)
			uniform.write({ along: d.vec2f(...along), sigma });
		const [a, b] = this.#textures;
		const encoder = root.createCommandEncoder();
		const into = (view: typeof a, draw: (pass: RenderPass) => void): void => {
			const pass = encoder.beginRenderPass({
				colorAttachments: [{ view, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
			});
			draw(pass);
			pass.end();
		};
		into(a, (pass) => {
			const splat = this.#splat
				.with(positionLayout, positions)
				.with(colourLayout, colours)
				.with(stateLayout, states)
				.with(pass);
			for (const [from, to] of spans) if (to > from) splat.draw(1, to - from, 0, from);
		});
		into(b, (pass) => this.#blur[0]!.with(pass).draw(3));
		into(a, (pass) => this.#blur[1]!.with(pass).draw(3));
		encoder.submit();
		this.#made = true;
	}

	/** Draw it into `pass`, under the points, at `opacity`; whether anything was drawn. */
	draw(pass: RenderPass, opacity: number): boolean {
		if (!this.#made || opacity <= 0) return false;
		this.#shade.with(pass).draw(6);
		return true;
	}

	/** Set how much of it shows, before the frame's pass. */
	fade(opacity: number): void {
		if (this.#made && opacity > 0) this.#field.write({ ...this.#place, opacity });
	}

	destroy(): void {
		for (const texture of this.#textures) texture.destroy();
		this.#field.buffer.destroy();
		for (const { uniform } of this.#blurs) uniform.buffer.destroy();
	}
}
