{
	// One half of a Gaussian, sideways or downward, to three of its widths either way.
	let at = vec2i(in.pos.xy);
	let size = vec2i(textureDimensions(source));
	let reach = i32(ceil(blur.sigma * 3.0));
	var sum = vec4f(0.0);
	var weight = 0.0;
	for (var i = -reach; i <= reach; i = i + 1) {
		let w = exp(-0.5 * f32(i * i) / (blur.sigma * blur.sigma));
		let texel = at + vec2i(blur.along) * i;
		weight = weight + w;
		if (all(texel >= vec2i(0)) && all(texel < size)) {
			sum = sum + textureLoad(source, texel, 0) * w;
		}
	}
	return sum / weight;
}
