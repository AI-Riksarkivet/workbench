(screen: vec2f) -> vec4f {
	// Device pixels from the top left to clip space; screen is y-down, clip space y-up.
	let clip = (screen / view.resolution) * 2.0 - vec2f(1.0, 1.0);
	return vec4f(clip.x, -clip.y, 0.0, 1.0);
}
