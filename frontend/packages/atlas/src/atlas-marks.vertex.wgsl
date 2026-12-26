{
	// One instance per marked point: a quad around its disc and its ring, its corner from the vertex index.
	var C = array<vec2f,6>(
		vec2f(-1.0,-1.0), vec2f(1.0,-1.0), vec2f(-1.0,1.0),
		vec2f(-1.0,1.0),  vec2f(1.0,-1.0), vec2f(1.0,1.0));
	let radius = max(u.pointSize * 0.5, in.iPos.w * u.ratio);
	let local = C[in.vi] * (radius + 6.0 * u.ratio);
	let p = (in.iPos.xy - u.center) * u.scale + view.resolution * 0.5 + local;
	let clip = (p / view.resolution) * 2.0 - vec2f(1.0, 1.0);
	return Out(vec4f(clip.x, -clip.y, 0.0, 1.0), local, radius, in.iFill.rgb, mix(u.page.rgb, in.iRing.rgb, in.iPos.z));
}
