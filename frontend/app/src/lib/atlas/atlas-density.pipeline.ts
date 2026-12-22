/**
 * The atlas's density (`atlas-density.ts`): the points splatted into a small square of data as their colours and their
 * count (`splat`), blurred by a Gaussian in two passes (`blur`), and drawn under the points as a wash and contour lines
 * (`shade`) (`atlas-density*.wgsl`). The first two run when the points change, never for a moved camera.
 */
import type { Program } from '#lib/gpu/core/pipelines.ts';
import {
	bindGroupLayout,
	bound,
	d,
	fragmentFn,
	premultipliedTarget,
	vertexFn,
	wgsl,
	type RenderPipeline,
	type Root,
} from '#lib/gpu/core/shaders.ts';
import { View } from '#lib/gpu/core/view.ts';
import { colourLayout, positionLayout, stateLayout } from './atlas-points.pipeline.ts';
import { ScatterUniforms } from './scatter-uniforms.ts';

/** The density's texels along each side. */
export const DENSITY_TEXELS = 384;
/** Half floats, which every WebGPU adapter blends and filters. */
const FORMAT = 'rgba16float';
/** The GPU memory a map's density takes: two textures of eight bytes a texel. */
export const DENSITY_BYTES = 2 * DENSITY_TEXELS ** 2 * 8;

export function densityTexture(root: Root) {
	return root
		.createTexture({ size: [DENSITY_TEXELS, DENSITY_TEXELS], format: FORMAT })
		.$usage('sampled', 'render');
}

/** The square of data the density is of. */
export const Field = d.struct({
	origin: d.vec2f,
	side: d.f32,
	/** The points a texel holds where the first contour stands. */
	start: d.f32,
	/** How much of the density shows, 0 to 1. */
	opacity: d.f32,
});
export const Blur = d.struct({ along: d.vec2f, sigma: d.f32 });

export const splatLayout = bindGroupLayout({ field: { uniform: Field } });
export const blurLayout = bindGroupLayout({
	blur: { uniform: Blur },
	source: { texture: d.texture2d(d.f32) },
});
export const shadeLayout = bindGroupLayout({
	u: { uniform: ScatterUniforms },
	view: { uniform: View },
	field: { uniform: Field },
	density: { texture: d.texture2d(d.f32) },
	smp: { sampler: 'filtering' },
});

export interface DensityPipelines {
	splat: RenderPipeline;
	blur: RenderPipeline;
	shade: RenderPipeline;
}

export const program: Program<DensityPipelines> = {
	name: 'atlas density',
	build: ({ root, format }, compile) => {
		const sum = { srcFactor: 'one', dstFactor: 'one', operation: 'add' } as const;
		const splat = root
			.createRenderPipeline({
				attribs: {
					iPos: positionLayout.attrib,
					iColor: colourLayout.attrib,
					iState: stateLayout.attrib,
				},
				vertex: vertexFn({
					in: { iPos: d.vec2f, iColor: d.vec4f, iState: d.vec4u },
					out: { pos: d.builtin.position, rgb: d.vec3f },
				})(wgsl('atlas/atlas-density-splat.vertex')).$uses(bound(splatLayout)),
				fragment: fragmentFn({ in: { rgb: d.vec3f }, out: d.vec4f })(
					wgsl('atlas/atlas-density-splat.fragment'),
				),
				targets: { format: FORMAT, blend: { color: sum, alpha: sum } },
				primitive: { topology: 'point-list' },
			})
			.$name('atlas density splat');
		const blur = root
			.createRenderPipeline({
				vertex: vertexFn({ in: { vi: d.builtin.vertexIndex }, out: { pos: d.builtin.position } })(
					wgsl('atlas/atlas-density-blur.vertex'),
				),
				fragment: fragmentFn({ in: { pos: d.builtin.position }, out: d.vec4f })(
					wgsl('atlas/atlas-density-blur.fragment'),
				).$uses(bound(blurLayout)),
				targets: { format: FORMAT },
				primitive: { topology: 'triangle-list' },
			})
			.$name('atlas density blur');
		const shade = root
			.createRenderPipeline({
				vertex: vertexFn({
					in: { vi: d.builtin.vertexIndex },
					out: { pos: d.builtin.position, uv: d.vec2f },
				})(wgsl('atlas/atlas-density.vertex')).$uses(bound(shadeLayout)),
				fragment: fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(
					wgsl('atlas/atlas-density.fragment'),
				).$uses(bound(shadeLayout)),
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('atlas density');
		compile(splat);
		compile(blur);
		compile(shade);
		return { splat, blur, shade };
	},
};
