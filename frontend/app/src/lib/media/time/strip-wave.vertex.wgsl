{
	// Two triangles over the whole canvas; each fragment is told its place as device pixels from the top left.
	let xs = array<f32, 6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
	let ys = array<f32, 6>(0.0, 0.0, 1.0, 1.0, 0.0, 1.0);
	let c = vec2f(xs[in.vi], ys[in.vi]);
	return Out(vec4f(c.x * 2.0 - 1.0, 1.0 - c.y * 2.0, 0.0, 1.0), c * view.resolution);
}
