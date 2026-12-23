{
	// How far inside each of its two long sides the pixel is, a side as the direction it faces: a ribbon's run beside each
	// other, an arrowhead's lean to its tip, which is at 0.
	let pointed = in.kind == 1u;
	let lean = select(0.0, in.size.y / max(in.size.x, 1e-4), pointed);
	let half = select(in.size.y, 0.0, pointed);
	let one = vec2f(lean, -1.0) / sqrt(1.0 + lean * lean);
	let two = vec2f(one.x, -one.y);
	// Counted by pixels as wide as a side meets them, a slanted one corner to corner. The shape holds what both sides do,
	// so a line thinner than a pixel is as faint as it is thin.
	let dx = dpdx(in.local);
	let dy = dpdy(in.local);
	let first = coverage((half + dot(in.local, one)) / (abs(dot(one, dx)) + abs(dot(one, dy))));
	let second = coverage((half + dot(in.local, two)) / (abs(dot(two, dx)) + abs(dot(two, dy))));
	var held = max(first + second - 1.0, 0.0);
	if (pointed) { held = held * coverage((in.size.x - in.local.x) / (abs(dx.x) + abs(dy.x))); }
	var colour = vec4f(u.edge.rgb, u.edge.a * in.share);
	if (in.look == 1u) { colour = u.lit; }
	if (in.look == 2u) { colour.a = colour.a * u.dimmed; }
	let a = colour.a * lightOf(held, u.page.rgb, mix(u.page.rgb, colour.rgb, colour.a));
	if (a <= 0.0) { discard; }
	// Premultiplied.
	return vec4f(colour.rgb * a, a);
}
