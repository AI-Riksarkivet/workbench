/** The uniforms every pipeline of the atlas's scatter reads (`gpu-scatter.svelte`, `atlas-thumb-layer.ts`): the
 *  camera, the point size and the dimmed and noise opacities. Their layout is the schema's. */
import { d } from 'typegpu';

export const ScatterUniforms = d.struct({
	center: d.vec2f, // data coords shown at canvas centre
	scale: d.f32, // device px per data unit
	pointSize: d.f32, // point diameter, device px
	resolution: d.vec2f, // device px
	filterAlpha: d.f32, // 0..1 opacity for DIMMED points (slider)
	noiseAlpha: d.f32, // 0..1 opacity for NOISE points
});
