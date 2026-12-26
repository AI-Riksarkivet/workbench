(colour: vec3f) -> vec3f {
	// What edges an outline of this colour, so it reads on a page of its own: black where the colour is the lighter of the
	// two to it, white where it is the darker, by WCAG's relative luminance.
	let linear = select(pow((colour + 0.055) / 1.055, vec3f(2.4)), colour / 12.92, colour <= vec3f(0.04045));
	return vec3f(select(1.0, 0.0, dot(linear, vec3f(0.2126, 0.7152, 0.0722)) > 0.179));
}
