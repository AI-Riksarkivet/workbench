{
	// One triangle over the whole target.
	var P = array<vec2f,3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
	return Out(vec4f(P[in.vi], 0.0, 1.0));
}
