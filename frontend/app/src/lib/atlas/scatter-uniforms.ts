/** The uniforms every pipeline of the atlas's scatter reads (`gpu-scatter.svelte`, `atlas-thumb-layer.ts`,
 *  `atlas-density.ts`): the camera, how the points are drawn, and the group a hovered point lights. Their layout is the
 *  schema's; the canvas's size is the surface's view (`#lib/gpu/core/view.ts`). */
import { d } from '#lib/gpu/core/shaders.ts';

export const ScatterUniforms = d.struct({
	center: d.vec2f, // data coords shown at canvas centre
	scale: d.f32, // device px per data unit
	ratio: d.f32, // device px per CSS px
	pointSize: d.f32, // point diameter, device px: the CSS size times the canvas's ratio
	opacity: d.f32, // 0..1 opacity of a point in view, by how many share it (`atlas-look.ts`)
	filterAlpha: d.f32, // 0..1 opacity for DIMMED points (slider)
	noiseAlpha: d.f32, // 0..1 opacity for NOISE points
	page: d.vec4f, // the page's colour, the rim between points that overlap
	near: d.vec4f, // the hovered point's colour, whose group stays lit while the rest dims; w 0 while none is hovered
});
