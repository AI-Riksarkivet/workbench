/**
 * The atlas's picture pipeline (`atlas-thumb-layer.ts`): one textured quad per laid-out cell, its picture a layer of
 * one texture array of tiles, framed in its point's colour, with its count drawn from a digit strip
 * (`atlas-pictures.*.wgsl`).
 */
import type { Program } from '@workbench/gpu/pipelines';
import {
	bindGroupLayout,
	bound,
	d,
	fragmentFn,
	premultipliedTarget,
	type RenderPipeline,
	type Root,
	vertexFn,
	vertexLayout,
} from '@workbench/gpu/shaders';
import { wgsl } from './shaders.ts';
import { View } from '@workbench/gpu/view';
import { TILE_CAP, TILE_PX } from './atlas-thumbs.ts';
import { ScatterUniforms } from './scatter-uniforms.ts';

/** One quad: its centre and half extent in data units, its tile and the part of it the picture fills, its point's
 *  state and colour, and the count its cell stands for. */
const ThumbInstance = d.unstruct({
	center: d.float32x2,
	half: d.float32x2,
	uvMax: d.float32x2,
	tile: d.uint32,
	state: d.uint32,
	count: d.uint32,
	rgb: d.unorm8x4,
});
export const thumbLayout = vertexLayout(d.disarrayOf(ThumbInstance), 'instance');
/** Bytes of one instance, as `ThumbInstance` packs them (no padding in an unstruct). */
export const STRIDE = 40;

export const ThumbUniforms = d.struct({
	glyph: d.vec2f, // one digit's cell in the strip, device px
	border: d.f32, // the frame's width, device px
});

/** The texture array the pictures are copied into: `TILE_CAP` tiles of `TILE_PX` texels. */
export function tilesTexture(root: Root) {
	return root
		.createTexture({ size: [TILE_PX, TILE_PX, TILE_CAP], format: 'rgba8unorm' })
		.$usage('sampled', 'render');
}

/** The digit strip's texture, `width` x `height` texels. */
export function digitsTexture(root: Root, width: number, height: number) {
	return root
		.createTexture({ size: [width, height], format: 'rgba8unorm' })
		.$usage('sampled', 'render');
}

/** What the picture pipeline reads: the map's uniforms, the surface's view, the pictures' own uniforms, the tiles, the
 *  digit strip and the sampler both are read through. */
export const picturesLayout = bindGroupLayout({
	u: { uniform: ScatterUniforms },
	view: { uniform: View },
	t: { uniform: ThumbUniforms },
	tiles: { texture: d.texture2dArray(d.f32) },
	digits: { texture: d.texture2d(d.f32) },
	smp: { sampler: 'filtering' },
});

/** The picture pipeline, built now rather than at its first draw. */
export const program: Program<RenderPipeline> = {
	name: 'atlas pictures',
	build: ({ root, format }, compile) => {
		const vertex = vertexFn({
			in: {
				vi: d.builtin.vertexIndex,
				iCenter: d.vec2f,
				iHalf: d.vec2f,
				iUv: d.vec2f,
				iTile: d.u32,
				iState: d.u32,
				iCount: d.u32,
				iRgb: d.vec4f,
			},
			out: {
				pos: d.builtin.position,
				local: d.vec2f, // 0..1 across the quad, y down
				size: d.vec2f, // the quad's size, device px
				uvMax: d.vec2f,
				rgb: d.vec3f,
				tile: d.interpolate('flat', d.u32),
				state: d.interpolate('flat', d.u32),
				count: d.interpolate('flat', d.u32),
			},
		})(wgsl('atlas-pictures.vertex')).$uses(bound(picturesLayout));
		const fragment = fragmentFn({
			in: {
				local: d.vec2f,
				size: d.vec2f,
				uvMax: d.vec2f,
				rgb: d.vec3f,
				tile: d.interpolate('flat', d.u32),
				state: d.interpolate('flat', d.u32),
				count: d.interpolate('flat', d.u32),
			},
			out: d.vec4f,
		})(wgsl('atlas-pictures.fragment')).$uses(bound(picturesLayout));
		const pipeline = root
			.createRenderPipeline({
				attribs: {
					iCenter: thumbLayout.attrib.center,
					iHalf: thumbLayout.attrib.half,
					iUv: thumbLayout.attrib.uvMax,
					iTile: thumbLayout.attrib.tile,
					iState: thumbLayout.attrib.state,
					iCount: thumbLayout.attrib.count,
					iRgb: thumbLayout.attrib.rgb,
				},
				vertex,
				fragment,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('atlas pictures');
		compile(pipeline);
		return pipeline;
	},
};
