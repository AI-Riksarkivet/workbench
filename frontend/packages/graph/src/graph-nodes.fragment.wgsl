{
	// The disc, a rim of the page's colour that parts it from what it lies over, and past that the ring of a node that
	// is hovered (the text's colour) or selected (the accent). A dimmed node is mixed toward the page, not faded, so no
	// edge shows through it.
	let far = length(in.local);
	let one = u.ratio;
	var rgb = in.rgb;
	if ((in.look & 2u) != 0u) { rgb = mix(u.page.rgb, rgb, u.dimmed); }
	let disc = lightOf(coverage(in.radius - far), u.page.rgb, rgb);
	let rim = coverage(in.radius + 1.5 * one - far);
	var ring = 0.0;
	var ringRgb = u.ink.rgb;
	if ((in.look & 12u) != 0u) {
		ring = coverage(in.radius + 4.5 * one - far) * (1.0 - coverage(in.radius + 2.0 * one - far));
		if ((in.look & 8u) != 0u) { ringRgb = u.lit.rgb; }
		ring = lightOf(ring, u.page.rgb, ringRgb);
	}
	var colour = mix(u.page.rgb, rgb, disc);
	var a = rim;
	if (ring > 0.0) {
		colour = mix(colour, ringRgb, ring);
		a = max(a, ring);
	}
	if (a <= 0.0) { discard; }
	// Premultiplied.
	return vec4f(colour * a, a);
}
