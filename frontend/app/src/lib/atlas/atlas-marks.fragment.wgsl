{
	// The point drawn whole over its neighbours, parted from them by the page's colour, and a ring around that.
	let far = length(in.local);
	let disc = coverage(in.radius - far);
	let gap = coverage(in.radius + 2.0 * u.ratio - far);
	let ring = coverage(in.radius + 4.5 * u.ratio - far);
	if (ring <= 0.0) { discard; }
	let rgb = mix(mix(in.ring, u.page.rgb, gap), in.fill, disc);
	return vec4f(rgb * ring, ring);
}
