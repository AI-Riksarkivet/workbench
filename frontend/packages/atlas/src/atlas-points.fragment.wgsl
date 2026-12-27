{
	// The opacity of each state: as it is (0), of no group (1) or dimmed (2), the last two standing back where many crowd; 3 is a
	// dot its cell's picture stands for. A point of another group than the hovered one's is dimmed with it.
	if (in.state == 3u) { discard; }
	// A round point: `quad` is device pixels from its middle.
	let size = select(u.pointSize, u.litSize, in.state == 0u);
	let radius = size * 0.5;
	let far = length(in.quad);
	var a = coverage(radius - far) * select(u.opacity, u.litOpacity, in.state == 0u);
	if (a <= 0.0) { discard; }
	if (in.state != 0u) { a = a * u.back; }
	if (in.state == 2u) { a = a * u.filterAlpha; }
	if (u.near.a > 0.0 && distance(in.rgb, u.near.rgb) > 0.01) { a = a * 0.3; }
	// Points large enough to be told apart are parted by a rim of the page's colour where they overlap.
	let rim = smoothstep(5.0 * u.ratio, 7.0 * u.ratio, size);
	let rgb = mix(in.rgb, u.page.rgb, rim * 0.75 * (1.0 - coverage(radius - u.ratio - far)));
	// Premultiplied: a = 0 draws nothing.
	return vec4f(rgb * a, a);
}
