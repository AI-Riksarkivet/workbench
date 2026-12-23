{
	// One instance per edge: a ribbon from the rim of its first node to the arrowhead at the rim of its second, each a
	// quad of its own (the first six corners, then the last six), a pixel larger than what it holds for its feathered edge.
	var T = array<f32,6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
	var S = array<f32,6>(-1.0, -1.0, 1.0, 1.0, -1.0, 1.0);
	let tail = (in.seg.xy - u.center) * u.scale + view.resolution * 0.5;
	let nose = (in.seg.zw - u.center) * u.scale + view.resolution * 0.5;
	let len = max(length(nose - tail), 1e-4);
	let dir = (nose - tail) / len;
	let perp = vec2f(-dir.y, dir.x);
	let radii = in.shape.xy * 0.5 * u.grow * u.ratio + vec2f(1.0, 1.0) * u.ratio;
	let width = (in.shape.z + select(0.0, 0.4, in.look.x == 1u)) * u.ratio;
	// An arrowhead is left out where it would be too small to read, or one of a crowd, and the ribbon runs on to the rim.
	let open = len - radii.x - radii.y;
	let head = (5.0 + 2.2 * in.shape.z) * u.ratio;
	let pointed = u.heads > 0.5 || in.look.x == 1u;
	let arrow = select(0.0, head, pointed && open > 2.5 * head);
	let start = tail + dir * radii.x;
	let end = nose - dir * radii.y;
	let at = T[in.vi % 6u];
	let side = S[in.vi % 6u];
	if (in.vi < 6u) {
		let reach = max(open - arrow * 0.9, 0.0);
		let along = mix(-1.0, reach + 1.0, at);
		let across = side * (width * 0.5 + 1.0);
		// Nothing of an edge whose nodes meet.
		let p = select(start, start + dir * along + perp * across, open > 0.0);
		return Out(toClip(p), vec2f(along, across), vec2f(reach, width * 0.5), 0u, in.look.x, in.shape.w);
	}
	let back = mix(-1.0, arrow + 1.0, at);
	let half = arrow * 0.42;
	let across = side * (half + 1.0);
	let p = select(end, end - dir * back + perp * across, arrow > 0.0);
	return Out(toClip(p), vec2f(back, across), vec2f(arrow, half), 1u, in.look.x, in.shape.w);
}
