{
	// Each point is one texel of the density's square of data, whatever the camera shows; one hidden, dimmed or left out
	// as noise is put outside it.
	let at = (in.iPos - field.origin) / field.side;
	if (in.iState.x != 0u) { return Out(vec4f(2.0, 2.0, 0.0, 1.0), in.iColor.rgb); }
	return Out(vec4f(at.x * 2.0 - 1.0, 1.0 - at.y * 2.0, 0.0, 1.0), in.iColor.rgb);
}
