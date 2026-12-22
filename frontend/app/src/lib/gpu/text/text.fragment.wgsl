{
	// The raster's red is the glyphs, its green the glyphs with a border around them: the border takes the page's colour
	// under the glyphs, so a name reads over whatever it crosses.
	var held = textureSampleLevel(rasters, smp, in.uv, 0.0).rg;
	if (view.deterministic == 1u) { held = step(vec2f(0.5, 0.5), held); }
	let ink = held.r * in.ink.a;
	let halo = held.g * in.halo.a * (1.0 - ink);
	// Premultiplied.
	return vec4f(in.ink.rgb * ink + in.halo.rgb * halo, ink + halo);
}
