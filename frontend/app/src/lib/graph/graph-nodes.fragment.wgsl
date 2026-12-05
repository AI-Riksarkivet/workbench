{
	// HIDDEN (3) is not drawn, the quad is masked round, and DIMMED (2) takes the dimmed opacity.
	if (in.state == 3u) { discard; }
	if (dot(in.quad, in.quad) > 0.25) { discard; }
	var a : f32 = 1.0;
	if (in.state == 2u) { a = u.dimmed; }
	// Premultiplied.
	return vec4f(in.rgb * a, a);
}
