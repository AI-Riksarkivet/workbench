{
	// One quad an instance. Its times are whole units as two words; each is placed by its difference from the origin,
	// taken as whole numbers, as CSS pixels from the canvas's left edge.
	let xs = array<f32, 6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
	let ys = array<f32, 6>(0.0, 0.0, 1.0, 1.0, 0.0, 1.0);
	let kind = in.what & 0xffu;
	let flags = (in.what >> 8u) & 0xffu;
	let row = (in.what >> 16u) & 0xffu;
	var x0 = offset(in.t0, ax.origin, ax.originFraction) * ax.pixelsPerUnit;
	var x1 = offset(in.t1, ax.origin, ax.originFraction) * ax.pixelsPerUnit;
	var hidden = false;
	if (kind == 0u || kind == 4u) {
		if ((flags & 16u) != 0u) {
			// Never narrower than a pixel and a half, about its middle.
			if (x1 - x0 < 1.5) {
				let middle = (x0 + x1) * 0.5;
				x0 = middle - 0.75;
				x1 = middle + 0.75;
			}
		} else {
			// A span of fewer units than the narrow bound is drawn by the block or the lone span that stands for it.
			let high = in.t1.y - in.t0.y - select(0u, 1u, in.t1.x < in.t0.x);
			hidden = high == 0u && (in.t1.x - in.t0.x) < ax.narrow;
		}
	} else if (kind == 1u || kind == 2u) {
		// A diamond or a tick, about its moment; not drawn on a row drawn as counts.
		x1 = x0 + 7.0;
		x0 = x0 - 7.0;
		hidden = row < 16u && ((ax.dense >> row) & 1u) == 1u;
	} else if (kind == 3u || kind == 6u) {
		x0 = 0.0;
		x1 = view.size.x;
	} else if (kind == 5u) {
		let at = (offset(ph.at, ax.origin, 0.0) + ph.fraction - ax.originFraction) * ax.pixelsPerUnit;
		x0 = at - 1.0;
		x1 = at + 1.0;
	}
	// Selected: one of the picks the axis names.
	var tagged = in.what & 0xffffffu;
	if (in.pick != 0xffffffffu && any(vec4u(in.pick) == ax.selected)) {
		tagged = tagged | 0x1000000u;
	}
	if (hidden) {
		return Out(vec4f(2.0, 2.0, 0.0, 1.0), vec2f(0.0), vec2f(0.0), in.colour, tagged);
	}
	// The quad is held to the canvas, so a span a million pixels wide keeps exact distances to the edges on screen.
	let left = clamp(x0, -16.0, view.size.x + 16.0);
	let right = clamp(x1, -16.0, view.size.x + 16.0);
	let x = mix(left, right, xs[in.vi]);
	let py = mix(in.y.x, in.y.y, ys[in.vi]);
	let position = vec4f(x / view.size.x * 2.0 - 1.0, 1.0 - py / view.size.y * 2.0, 0.0, 1.0);
	return Out(position, vec2f(x - x0, py - in.y.x), vec2f(x1 - x, in.y.y - py), in.colour, tagged);
}
