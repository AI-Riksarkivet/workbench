(held: f32, page: vec3f, colour: vec3f) -> f32 {
	// The opacity of a pixel that holds `held` of a shape of `colour` over `page`: the one that makes it as bright as that
	// share of the light. `held` itself mixes the numbers the screen is sent, not the light: on a dark page a pixel half
	// held is then a quarter as bright as a whole one, and a thin line at a slant is a row of beads.
	let luma = vec3f(0.2126, 0.7152, 0.0722);
	let least = dot(page, luma);
	let most = dot(colour, luma);
	if (held <= 0.0 || held >= 1.0 || abs(most - least) < 0.004) { return held; }
	let seen = pow(mix(pow(least, 2.2), pow(most, 2.2), held), 1.0 / 2.2);
	return (seen - least) / (most - least);
}
