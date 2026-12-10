/**
 * The image stage's picture pipeline (`picture.ts`, `docs/design/renderer.md` §3): the picture as one quad over its
 * image units, placed by the stage's view, sampled from its own texture (a still's mipmapped one, or the texture a
 * video's frames are copied into) and adjusted by the sliders in the same fragment (`picture.*.wgsl`).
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
import { View } from '#lib/gpu/core/view.ts';

/**
 * Where the picture is on the canvas: its image units (x right, y down) to CSS pixels from the canvas's top left, as
 * `origin + axisX * x + axisY * y`, which carries the zoom, the pan and a turn of the view; and the picture's size in
 * image units. A layer drawn over the picture (`StageLayer`) reads the same uniform, so it is drawn in the same place.
 */
export const PictureView = d.struct({
	axisX: d.vec2f,
	axisY: d.vec2f,
	origin: d.vec2f,
	size: d.vec2f,
});

/** The sliders: each 1 is the picture as it is. One uniform, so a slider's tick is one write and the frame's one pass. */
export const Adjust = d.struct({
	brightness: d.f32,
	contrast: d.f32,
	saturation: d.f32,
});

/** The picture's format: sampled as linear light, so filtering and its mipmaps average light, not code values. */
export const PICTURE_FORMAT: GPUTextureFormat = 'rgba8unorm-srgb';

/** What the picture pipeline reads: the surface's view, where the picture is, the sliders, its texture and sampler. */
export const pictureLayout = bindGroupLayout({
	view: { uniform: View },
	pv: { uniform: PictureView },
	adj: { uniform: Adjust },
	tex: { texture: d.texture2d(d.f32) },
	smp: { sampler: 'filtering' },
});

export const program: Program<RenderPipeline> = {
	name: 'image stage picture',
	build: ({ root, format }, compile) => {
		const vertex = vertexFn({
			in: { vi: d.builtin.vertexIndex },
			out: { position: d.builtin.position, uv: d.vec2f },
		})(wgsl('media/image/picture.vertex')).$uses(bound(pictureLayout));
		const toEncoded = wgslFn([d.vec3f], d.vec3f)(wgsl('media/image/picture-encode'));
		const adjusted = wgslFn(
			[d.vec3f],
			d.vec3f,
		)(wgsl('media/image/picture-adjust')).$uses(bound(pictureLayout));
		const fragment = fragmentFn({ in: { uv: d.vec2f }, out: d.vec4f })(
			wgsl('media/image/picture.fragment'),
		).$uses(bound(pictureLayout, { toEncoded, adjusted }));
		const pipeline = root
			.createRenderPipeline({
				vertex,
				fragment,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('image stage picture');
		compile(pipeline);
		return pipeline;
	},
};
