/**
 * The time strip's pipeline (`rects.ts`): coloured rectangles, one instanced quad each, in CSS pixels from the canvas's
 * top left (`rects.vertex.wgsl`, `rects.fragment.wgsl`).
 */
import type { PipelineGpu, Program } from './core/programs.ts';
import {
	d,
	fragmentFn,
	premultipliedTarget,
	vertexFn,
	vertexLayout,
	wgsl,
	type RenderPipeline,
} from './core/shaders.ts';

/** One rectangle: its corners (x0, y0, x1, y1), then its colour (r, g, b, a in [0, 1]). */
const Rect = d.struct({ rect: d.vec4f, colour: d.vec4f });
export const rectLayout = vertexLayout(d.arrayOf(Rect), 'instance');

/** Floats per rectangle, in `Rect`'s order: what a caller packs each rectangle into. */
export const RECT_FLOATS = d.sizeOf(Rect) / Float32Array.BYTES_PER_ELEMENT;

export function rectPipeline({ root, format, view }: PipelineGpu): RenderPipeline {
	const vertex = vertexFn({
		in: { corner: d.builtin.vertexIndex, rect: d.vec4f, colour: d.vec4f },
		out: { position: d.builtin.position, colour: d.vec4f },
	})(wgsl('gpu/rects.vertex')).$uses({ view });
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
	pipeline.initSync();
	return pipeline;
}

export const program: Program = { name: 'time strip', build: (gpu) => [rectPipeline(gpu)] };
