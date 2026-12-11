/**
 * The image stage's picture drawn from a film frame's planes (`picture.ts`, `docs/design/renderer.md` §4.2): the
 * picture's own quad, view and sliders (`pictureLayout`, its `tex` the luma plane), and a bind group of the chroma
 * planes and their conversion to RGB (`planesLayout`), converted in the fragment as it samples them.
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
	wgslFn,
	type RenderPipeline,
} from '#lib/gpu/core/shaders.ts';
import { pictureLayout } from './picture.pipeline.ts';

/** Samples to encoded RGB: each channel `row.xyz · (y, u, v) + row.w` (`yuvToRgb`); `interleaved` 1 when U and V are
 *  one plane's two channels (NV12), 0 when each is its own (I420). */
export const PlanesConversion = d.struct({
	r: d.vec4f,
	g: d.vec4f,
	b: d.vec4f,
	interleaved: d.u32,
});

/** A frame slot's chroma planes and their conversion; its luma plane is the picture's `tex`. With interleaved chroma
 *  `cr` is bound to the same plane as `cb` and not read. */
export const planesLayout = bindGroupLayout({
	cb: { texture: d.texture2d(d.f32) },
	cr: { texture: d.texture2d(d.f32) },
	conv: { uniform: PlanesConversion },
});

export const program: Program<RenderPipeline> = {
	name: 'image stage picture from planes',
	build: ({ root, format }, compile) => {
		const vertex = vertexFn({
			in: { vi: d.builtin.vertexIndex },
			out: { position: d.builtin.position, uv: d.vec2f },
		})(wgsl('media/image/picture.vertex')).$uses(bound(pictureLayout));
		const adjusted = wgslFn(
			[d.vec3f],
			d.vec3f,
		)(wgsl('media/image/picture-adjust')).$uses(bound(pictureLayout));
		const fragment = fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(
			wgsl('media/image/picture-planes.fragment'),
		).$uses(bound([pictureLayout, planesLayout], { adjusted }));
		const pipeline = root
			.createRenderPipeline({
				vertex,
				fragment,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('image stage picture from planes');
		compile(pipeline);
		return pipeline;
	},
};
