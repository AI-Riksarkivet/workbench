{
	// How far inside its shape the pixel is: a ribbon's nearer long side, or an arrowhead's nearest side, its tip at 0.
	var inside = in.size.y - abs(in.local.y);
	if (in.kind == 1u) {
		let lean = in.size.y / max(in.size.x, 1e-4);
		inside = min(in.size.x - in.local.x, (in.local.x * lean - abs(in.local.y)) / sqrt(1.0 + lean * lean));
	}
	var colour = u.edge;
	if (in.look == 1u) { colour = u.lit; }
	if (in.look == 2u) { colour.a = colour.a * u.dimmed; }
	let a = colour.a * coverage(inside);
	if (a <= 0.0) { discard; }
	// Premultiplied.
	return vec4f(colour.rgb * a, a);
}
