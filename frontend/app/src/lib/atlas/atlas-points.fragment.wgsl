{
	// The opacity of each membership state. Priority: HIDDEN (3) > DIMMED (2, filtered out or not selected) >
	// NOISE (1) > NORMAL (0).
	if (in.state == 3u) { discard; }
	// A round point.
	if (dot(in.quad, in.quad) > 0.25) { discard; }
	var a : f32 = 1.0;
	if (in.state == 2u) { a = u.filterAlpha; }
	else if (in.state == 1u) { a = u.noiseAlpha; }
	// Premultiplied: a = 0 draws nothing.
	return vec4f(in.rgb * a, a);
}
