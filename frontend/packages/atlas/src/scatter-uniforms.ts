/** The uniforms every pipeline of the atlas's scatter reads (`gpu-scatter.svelte`, `atlas-thumb-layer.ts`): the camera, how the points are drawn, and the group a hovered point lights. Their layout is the
 *  schema's; the canvas's size is the surface's view (`@workbench/gpu/view`). */
import { d } from '@workbench/gpu/shaders';

export const ScatterUniforms = d.struct({
	center: d.vec2f, // data coords shown at canvas centre
	scale: d.f32, // device px per data unit
	ratio: d.f32, // device px per CSS px
	pointSize: d.f32, // point diameter, device px: the CSS size times the canvas's ratio
	opacity: d.f32, // 0..1 opacity of a point in view, by how many share it (`atlas-look.ts`)
	litSize: d.f32, // the same of a point drawn as itself: larger where a filter or a selection lit it among others
	litOpacity: d.f32,
	filterAlpha: d.f32, // 0..1 opacity for DIMMED points (slider)
	back: d.f32, // 0..1 how strong a point that stands back is drawn beside the rest (`atlas-look.ts`)
	page: d.vec4f, // the page's colour, the rim between points that overlap
	near: d.vec4f, // the hovered point's colour, whose group stays lit while the rest dims; w 0 while none is hovered
});
