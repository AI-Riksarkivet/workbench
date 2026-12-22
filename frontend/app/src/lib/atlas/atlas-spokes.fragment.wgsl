{
	let a = in.ink.a * coverage(in.reach - abs(in.off));
	if (a <= 0.0) { discard; }
	return vec4f(in.ink.rgb * a, a);
}
