{
	// One quad per picture, centred on its cell, its half extent given as data units.
	var C = array<vec2f,6>(
		vec2f(-1.0,-1.0), vec2f(1.0,-1.0), vec2f(-1.0,1.0),
		vec2f(-1.0,1.0),  vec2f(1.0,-1.0), vec2f(1.0,1.0));
	let corner = C[in.vi];
	let half = in.iHalf * u.scale;
	let p = (in.iCenter - u.center) * u.scale + view.resolution * 0.5 + corner * half;
	let clip = (p / view.resolution) * 2.0 - vec2f(1.0, 1.0);
	return Out(vec4f(clip.x, -clip.y, 0.0, 1.0), corner * 0.5 + vec2f(0.5, 0.5), half * 2.0, in.iUv,
		in.iRgb.rgb, in.iTile, in.iState, in.iCount);
}
