(style: vec2u) -> vec4f {
	// A row's colour and its layer's opacity, the share each part's alpha is drawn at: the highlight's, whole, while it is
	// selected or under the pointer, else its own. Where nothing can be done to what is pointed at it keeps its colour,
	// whole too.
	if ((style.y & 2u) != 0u || ((style.y & 4u) != 0u && sh.pointedOwn == 0u)) {
		return vec4f(sh.highlight.rgb, 1.0);
	}
	if ((style.y & 4u) != 0u) {
		return vec4f(unpack4x8unorm(style.x).rgb, 1.0);
	}
	return unpack4x8unorm(style.x);
}
