{
	// How crowded this place is, as doublings over the crowding a contour starts at: a wash that deepens with it, and a
	// thin line at every doubling, both of the colour of the points here.
	let held = textureSampleLevel(density, smp, in.uv, 0.0);
	let level = log2(max(held.a, 1e-6) / field.start);
	let slope = max(fwidth(level), 1e-5);
	let part = fract(level);
	let line = 1.0 - smoothstep(0.35, 1.25, min(part, 1.0 - part) / slope / u.ratio);
	if (level <= -0.5) { discard; }
	let wash = 0.3 * smoothstep(0.0, 6.0, level) + 0.07 * smoothstep(-0.5, 0.0, level);
	// Where the doublings crowd closer than lines can be told apart there are none.
	let lines = 0.5 * line * step(-0.02, level) * (1.0 - smoothstep(0.12, 0.3, slope));
	let a = clamp(wash + lines, 0.0, 1.0) * field.opacity;
	return vec4f(held.rgb / max(held.a, 1e-6) * a, a);
}
