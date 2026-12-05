{
	// One instance per edge: a unit quad expanded into a ribbon of the line width (device pixels) along A -> B.
	var T = array<f32,6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
	var S = array<f32,6>(-0.5, -0.5, 0.5, 0.5, -0.5, 0.5);
	let a = (in.seg.xy - u.center) * u.scale + view.resolution * 0.5;
	let b = (in.seg.zw - u.center) * u.scale + view.resolution * 0.5;
	var dir = b - a;
	let len = max(length(dir), 1e-4);
	dir = dir / len;
	let perp = vec2f(-dir.y, dir.x);
	let p = mix(a, b, T[in.vi]) + perp * (S[in.vi] * u.lineWidth);
	return Out(toClip(p));
}
