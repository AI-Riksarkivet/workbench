{
	// Straight colour, premultiplied on output.
	return vec4f(in.colour.rgb * in.colour.a, in.colour.a);
}
