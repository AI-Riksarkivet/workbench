{
	// The state's opacity, as a dot's: HIDDEN is never drawn, DIMMED takes its uniform. One of no group is as
	// solid as any other: a picture is drawn only where each is read by itself.
	if (in.state == 3u) { discard; }
	var a : f32 = 1.0;
	if (in.state == 2u) { a = u.filterAlpha; }
	var rgb = textureSampleLevel(tiles, smp, in.local * in.uvMax, in.tile, 0.0).rgb;
	let px = in.local * in.size;
	let b = t.border;
	if (px.x < b || px.y < b || px.x > in.size.x - b || px.y > in.size.y - b) { rgb = in.rgb; }
	// The count, top right, on a dark plate: up to five figures from the strip, since a picture placed at its point
	// may take its neighbours' counts as well as its own cell's.
	if (in.count > 1u) {
		var n = 1u;
		var top = 10u;
		while (in.count >= top && n < 5u) { n = n + 1u; top = top * 10u; }
		let g = t.glyph;
		let pad = b;
		let plate = vec2f(f32(n) * g.x + 2.0 * pad, g.y + 2.0 * pad);
		let origin = vec2f(in.size.x - b - plate.x, b);
		let q = px - origin;
		if (q.x >= 0.0 && q.y >= 0.0 && q.x < plate.x && q.y < plate.y) {
			let gp = q - vec2f(pad, pad);
			var ink = 0.0;
			if (gp.x >= 0.0 && gp.y >= 0.0 && gp.x < f32(n) * g.x && gp.y < g.y) {
				let slot = u32(gp.x / g.x);
				var div = 1u;
				for (var k = slot + 1u; k < n; k = k + 1u) { div = div * 10u; }
				let digit = (in.count / div) % 10u;
				let within = vec2f(gp.x - f32(slot) * g.x, gp.y);
				let uv = vec2f((f32(digit) * g.x + within.x) / (10.0 * g.x), within.y / g.y);
				ink = textureSampleLevel(digits, smp, uv, 0.0).a;
			}
			rgb = mix(vec3f(0.06, 0.06, 0.08), vec3f(1.0, 1.0, 1.0), ink);
		}
	}
	return vec4f(rgb * a, a);
}
