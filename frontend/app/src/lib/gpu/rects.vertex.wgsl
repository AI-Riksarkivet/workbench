{
	// One rectangle per instance, its corner from the vertex index; its corners (x0, y0, x1, y1) are CSS pixels
	// from the canvas's top left.
	let xs = array<f32, 6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
	let ys = array<f32, 6>(0.0, 0.0, 1.0, 1.0, 0.0, 1.0);
	let p = vec2f(mix(in.rect.x, in.rect.z, xs[in.corner]), mix(in.rect.y, in.rect.w, ys[in.corner]));
	let position = vec4f(p.x / view.size.x * 2.0 - 1.0, 1.0 - p.y / view.size.y * 2.0, 0.0, 1.0);
	return Out(position, in.colour);
}
