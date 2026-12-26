/**
 * The canvases' text pipeline (`text-layer.ts`): one instanced quad per name or icon, sampled from the texture its
 * raster lies in (`text-atlas.ts`), drawn in its ink over a border of the page's colour (`text.*.wgsl`).
 */
import type { Program } from '../core/pipelines.ts';
import {
	bindGroupLayout,
	bound,
	d,
	fragmentFn,
	premultipliedTarget,
	vertexFn,
	vertexLayout,
	type RenderPipeline,
	type Root,
} from '../core/shaders.ts';
import { wgsl } from '../wgsl.ts';
import { View } from '../core/view.ts';

/** One quad: its middle and half size in device pixels, its direction as a unit vector, its raster's corners in texels,
 *  and its two colours. */
const TextInstance = d.unstruct({
	middle: d.float32x2,
	half: d.float32x2,
	turn: d.float32x2,
	from: d.float32x2,
	to: d.float32x2,
	ink: d.unorm8x4,
	halo: d.unorm8x4,
});
export const textInstances = vertexLayout(d.disarrayOf(TextInstance), 'instance');
/** Bytes of one instance, as `TextInstance` packs them. */
export const TEXT_STRIDE = 48;

/** The rasters' texture: two channels a texel, the ink and the ink with its border. */
export function rasterTexture(root: Root, width: number, height: number) {
	return root.createTexture({ size: [width, height], format: 'rg8unorm' }).$usage('sampled');
}

export const textLayout = bindGroupLayout({
	view: { uniform: View },
	rasters: { texture: d.texture2d(d.f32) },
	smp: { sampler: 'filtering' },
});

export const program: Program<RenderPipeline> = {
	name: 'canvas text',
	build: ({ root, format }, compile) => {
		const vertex = vertexFn({
			in: {
				vi: d.builtin.vertexIndex,
				iMiddle: d.vec2f,
				iHalf: d.vec2f,
				iTurn: d.vec2f,
				iFrom: d.vec2f,
				iTo: d.vec2f,
				iInk: d.vec4f,
				iHalo: d.vec4f,
			},
			out: {
				pos: d.builtin.position,
				uv: d.vec2f,
				ink: d.interpolate('flat', d.vec4f),
				halo: d.interpolate('flat', d.vec4f),
			},
		})(wgsl('text/text.vertex')).$uses(bound(textLayout));
		const fragment = fragmentFn({
			in: {
				uv: d.vec2f,
				ink: d.interpolate('flat', d.vec4f),
				halo: d.interpolate('flat', d.vec4f),
			},
			out: d.vec4f,
		})(wgsl('text/text.fragment')).$uses(bound(textLayout));
		const pipeline = root
			.createRenderPipeline({
				attribs: {
					iMiddle: textInstances.attrib.middle,
					iHalf: textInstances.attrib.half,
					iTurn: textInstances.attrib.turn,
					iFrom: textInstances.attrib.from,
					iTo: textInstances.attrib.to,
					iInk: textInstances.attrib.ink,
					iHalo: textInstances.attrib.halo,
				},
				vertex,
				fragment,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('canvas text');
		compile(pipeline);
		return pipeline;
	},
};
