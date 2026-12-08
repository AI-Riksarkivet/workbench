/**
 * The time strip's pipeline (`rects.ts`): coloured rectangles, one instanced quad each, in CSS pixels from the canvas's
 * top left (`rects.vertex.wgsl`, `rects.fragment.wgsl`), reading the surface's view alone.
 */
import type { Program } from './core/pipelines.ts';
import {
	bindGroupLayout,
	bound,
	d,
	fragmentFn,
	premultipliedTarget,
	vertexFn,
	vertexLayout,
	wgsl,
	type RenderPipeline,
} from './core/shaders.ts';
import { View } from './core/view.ts';

/** One rectangle: its corners (x0, y0, x1, y1), then its colour (r, g, b, a in [0, 1]). */
const Rect = d.struct({ rect: d.vec4f, colour: d.vec4f });
export const rectLayout = vertexLayout(d.arrayOf(Rect), 'instance');

/** Floats per rectangle, in `Rect`'s order: what a caller packs each rectangle into. */
export const RECT_FLOATS = d.sizeOf(Rect) / Float32Array.BYTES_PER_ELEMENT;

/** What the pipeline reads: the surface's view. */
export const rectsLayout = bindGroupLayout({ view: { uniform: View } });

export const program: Program<RenderPipeline> = {
	name: 'time strip',
	build: ({ root, format }, compile) => {
		const vertex = vertexFn({
			in: { corner: d.builtin.vertexIndex, rect: d.vec4f, colour: d.vec4f },
			out: { position: d.builtin.position, colour: d.vec4f },
		})(wgsl('gpu/rects.vertex')).$uses(bound(rectsLayout));
		const fragment = fragmentFn({ in: { colour: d.vec4f }, out: d.vec4f })(
			wgsl('gpu/rects.fragment'),
		);
		const pipeline = root
			.createRenderPipeline({
				attribs: rectLayout.attrib,
				vertex,
				fragment,
				targets: premultipliedTarget(format),
				primitive: { topology: 'triangle-list' },
			})
			.$name('time strip');
		compile(pipeline);
		return pipeline;
	},
};
