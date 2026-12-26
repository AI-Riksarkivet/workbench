{
	// What an instance is drawn as, by its kind. Every edge is a hard one; the colour is straight, premultiplied on
	// output. `near` is the fragment's distance from the instance's left and top, `far` from its right and bottom.
	let kind = in.what & 0xffu;
	let flags = (in.what >> 8u) & 0xffu;
	let row = (in.what >> 16u) & 0xffu;
	let selected = (in.what & 0x1000000u) != 0u;
	var c = in.colour;
	if (kind == 0u) {
		let hollow = (flags & 1u) != 0u;
		let outlined = selected || hollow;
		let line = select(1.0, 2.0, selected);
		let ends = in.near.x < line || in.far.x < line;
		let sides = in.near.y < line || in.far.y < line;
		if ((ends && (outlined || (flags & 2u) != 0u)) || (sides && outlined)) {
			c = select(vec4f(in.colour.rgb, 1.0), ax.selection, selected);
		} else {
			if (hollow) { discard; }
			// A turn leaves a pixel of the panel before its neighbour.
			if ((flags & 4u) != 0u && in.near.x + in.far.x > 2.0 && in.far.x < 1.0) { discard; }
			// A span of its own colour is tinted, so the strip shows through.
			if ((flags & 8u) != 0u) {
				c.a = c.a * select(0.45, 0.75, selected);
			}
		}
	} else if (kind == 1u) {
		// A diamond about the moment, larger and of the selection's colour when selected.
		let p = (in.near - in.far) * 0.5;
		if (abs(p.x) + abs(p.y) > select(4.5, 6.0, selected)) { discard; }
		if (selected) { c = ax.selection; }
	} else if (kind == 2u) {
		let p = (in.near - in.far) * 0.5;
		if (abs(p.x) > 1.0 || in.near.y < 4.0 || in.far.y < 4.0) { discard; }
	} else if (kind == 4u) {
		// A block of merged spans: its fill, and its outline at full strength; of the selection's colour and twice as
		// thick when the selected span is one of those it stands for.
		let line = select(1.0, 2.0, selected);
		if (in.near.x < line || in.far.x < line || in.near.y < line || in.far.y < line) {
			c = select(vec4f(c.rgb, 1.0), ax.selection, selected);
		}
	} else if (kind == 6u) {
		// A lane of marks as counts: each column as strong as its share of the most on the row.
		let column = min(u32(in.near.x * ax.densityScale), 4095u);
		let share = textureLoad(dens, vec2u(column, min(row, 15u)), 0).r;
		if (share == 0u) { discard; }
		c.a = c.a * (0.2 + 0.8 * f32(share) / 255.0);
	}
	return vec4f(c.rgb * c.a, c.a);
}
