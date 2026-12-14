{
	// Six vertices a mask: its box as two triangles, its page's texels stretched over it, tinted by its row's colour.
	let record = masks[in.vi / 6u];
	let style = styles[record.row];
	let flags = style.y & 0xffu;
	// Hidden: a degenerate triangle outside the canvas.
	if ((flags & 1u) != 0u) {
		return Out(vec4f(2.0, 2.0, 0.0, 1.0), vec2f(0.0), vec2f(0.0), vec2f(0.0), 0u, vec4f(0.0));
	}
	let xs = array<f32, 6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
	let ys = array<f32, 6>(0.0, 0.0, 1.0, 1.0, 0.0, 1.0);
	let corner = vec2f(xs[in.vi % 6u], ys[in.vi % 6u]);
	let at = toDevice(record.box.xy + corner * record.box.zw);
	let clip = vec4f(at.x / view.resolution.x * 2.0 - 1.0, 1.0 - at.y / view.resolution.y * 2.0, 0.0, 1.0);
	let origin = vec2f(f32(record.at & 0xffffu), f32(record.at >> 16u));
	let size = vec2f(f32(record.size & 0xffffu), f32(record.size >> 16u));
	let rgb = rowColour(style);
	// Dimmed: the place a dragged mask left.
	let alpha = select(sh.maskAlpha, sh.maskAlpha * sh.dimAlpha, (flags & 16u) != 0u);
	return Out(clip, origin + corner * size, origin + vec2f(0.5), origin + size - vec2f(0.5), record.page, vec4f(rgb, alpha));
}
