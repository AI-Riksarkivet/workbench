(style: vec2u) -> vec3f {
	// A row's colour: the highlight's while it is selected or under the pointer, else its own.
	if ((style.y & 6u) != 0u) {
		return sh.highlight.rgb;
	}
	return unpack4x8unorm(style.x).rgb;
}
