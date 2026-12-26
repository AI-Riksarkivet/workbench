{
	// One instance per node: a quad around its disc with room for the ring it may carry, its corner from the vertex index.
	var C = array<vec2f,6>(
		vec2f(-1.0,-1.0), vec2f(1.0,-1.0), vec2f(-1.0,1.0),
		vec2f(-1.0,1.0),  vec2f(1.0,-1.0), vec2f(1.0,1.0));
	let radius = in.iSize * 0.5 * u.grow * u.ratio;
	let local = C[in.vi] * (radius + 6.0 * u.ratio);
	let p = (in.iPos - u.center) * u.scale + view.resolution * 0.5 + local;
	return Out(toClip(p), in.iColor.rgb, local, radius, in.iLook.x);
}
