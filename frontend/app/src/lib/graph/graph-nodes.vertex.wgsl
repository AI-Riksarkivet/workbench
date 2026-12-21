{
	// One instance per node: a quad of the node's size across (CSS pixels, at the canvas's ratio), its corner from the
	// vertex index.
	var C = array<vec2f,6>(
		vec2f(-0.5,-0.5), vec2f(0.5,-0.5), vec2f(-0.5,0.5),
		vec2f(-0.5,0.5),  vec2f(0.5,-0.5), vec2f(0.5,0.5));
	let corner = C[in.vi];
	let screen = (in.iPos - u.center) * u.scale + view.resolution * 0.5;
	let p = screen + corner * (in.iSize * u.ratio);
	return Out(toClip(p), in.iColor.rgb, corner, in.iState.x);
}
