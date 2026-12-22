{
	// One instance per spoke: a line of a pixel and a half between the two points, a pixel larger each side for its
	// feathered edge.
	var T = array<f32,6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
	var S = array<f32,6>(-1.0, -1.0, 1.0, 1.0, -1.0, 1.0);
	let tail = (in.iEnds.xy - u.center) * u.scale + view.resolution * 0.5;
	let nose = (in.iEnds.zw - u.center) * u.scale + view.resolution * 0.5;
	let along = nose - tail;
	let dir = along / max(length(along), 1e-4);
	let reach = 0.75 * u.ratio;
	let off = S[in.vi] * (reach + 1.0);
	let p = tail + along * T[in.vi] + vec2f(-dir.y, dir.x) * off;
	let clip = (p / view.resolution) * 2.0 - vec2f(1.0, 1.0);
	return Out(vec4f(clip.x, -clip.y, 0.0, 1.0), off, reach, in.iInk);
}
