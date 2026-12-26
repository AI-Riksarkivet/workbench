{
	// One instance per name or icon: its raster's rectangle, by its middle and half size (device pixels), turned by its
	// direction (a relationship's name lies along its edge).
	var C = array<vec2f,6>(
		vec2f(-1.0,-1.0), vec2f(1.0,-1.0), vec2f(-1.0,1.0),
		vec2f(-1.0,1.0),  vec2f(1.0,-1.0), vec2f(1.0,1.0));
	let corner = C[in.vi];
	let along = corner.x * in.iHalf.x;
	let down = corner.y * in.iHalf.y;
	let p = in.iMiddle + in.iTurn * along + vec2f(-in.iTurn.y, in.iTurn.x) * down;
	let clip = (p / view.resolution) * 2.0 - vec2f(1.0, 1.0);
	let uv = mix(in.iFrom, in.iTo, (corner + vec2f(1.0, 1.0)) * 0.5);
	return Out(vec4f(clip.x, -clip.y, 0.0, 1.0), uv / vec2f(textureDimensions(rasters)), in.iInk, in.iHalo);
}
