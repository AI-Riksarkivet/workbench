{
	// The square of data the splat covered, where the camera shows it.
	var C = array<vec2f,6>(
		vec2f(0.0,0.0), vec2f(1.0,0.0), vec2f(0.0,1.0),
		vec2f(0.0,1.0), vec2f(1.0,0.0), vec2f(1.0,1.0));
	let uv = C[in.vi];
	let data = field.origin + uv * field.side;
	let screen = (data - u.center) * u.scale + view.resolution * 0.5;
	let clip = (screen / view.resolution) * 2.0 - vec2f(1.0, 1.0);
	return Out(vec4f(clip.x, -clip.y, 0.0, 1.0), uv);
}
