{
	// What both sides of the line hold of the pixel, counted by pixels as wide as the line meets them.
	let across = abs(dpdx(in.off)) + abs(dpdy(in.off));
	let held = coverage((in.reach - in.off) / across) + coverage((in.reach + in.off) / across) - 1.0;
	let a = in.ink.a * lightOf(max(held, 0.0), u.page.rgb, mix(u.page.rgb, in.ink.rgb, in.ink.a));
	if (a <= 0.0) { discard; }
	return vec4f(in.ink.rgb * a, a);
}
