{
	// The opacity of each membership state. Priority: HIDDEN (3) > DIMMED (2, filtered out or not selected) >
	// NOISE (1) > NORMAL (0); a point of another group than the hovered one's is dimmed with it.
	if (in.state == 3u) { discard; }
	// A round point: `quad` is device pixels from its middle.
	let radius = u.pointSize * 0.5;
	let far = length(in.quad);
	var a = coverage(radius - far) * u.opacity;
	if (a <= 0.0) { discard; }
	if (in.state == 2u) { a = a * u.filterAlpha; }
	else if (in.state == 1u) { a = a * u.noiseAlpha; }
	if (u.near.a > 0.0 && distance(in.rgb, u.near.rgb) > 0.01) { a = a * 0.3; }
	// Points large enough to be told apart are parted by a rim of the page's colour where they overlap.
	let rim = smoothstep(5.0 * u.ratio, 7.0 * u.ratio, u.pointSize);
	let rgb = mix(in.rgb, u.page.rgb, rim * 0.75 * (1.0 - coverage(radius - u.ratio - far)));
	// Premultiplied: a = 0 draws nothing.
	return vec4f(rgb * a, a);
}
