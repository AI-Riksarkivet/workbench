{
	// The texel grid is the luma plane's, the frame's own pixels: magnified past 2x each pixel is drawn whole, its edge
	// feathered over one screen pixel, as the picture's own fragment draws a texel (`picture.fragment.wgsl`); the chroma
	// is read at the same place, filtered between its half-size texels.
	let size = vec2f(textureDimensions(tex));
	let t = in.uv * size;
	let span = max(fwidth(t), vec2f(1e-6));
	let seam = floor(t + vec2f(0.5));
	var sharp = seam + clamp((t - seam) / span, vec2f(-0.5), vec2f(0.5));
	if (view.deterministic == 1u) {
		sharp = floor(t) + vec2f(0.5);
	}
	let at = select(in.uv, sharp / size, max(span.x, span.y) < 0.5);
	// A frame slot has one level: no mipmaps to choose between.
	let y = textureSampleLevel(tex, smp, at, 0.0).r;
	// Chroma on its own grid: each chroma texel covers two luma pixels a side, sited at their centre (MPEG-1's siting,
	// as Chromium 159's own copy draws a frame: the two agree within a level on the suite's films, an odd size's
	// included). An odd size's last chroma texel covers one luma pixel and half of nothing, so the place is counted as
	// luma pixels and halved, not taken as the same share of each plane.
	let chroma = (at * size) * 0.5 / vec2f(textureDimensions(cb));
	let c = textureSampleLevel(cb, smp, chroma, 0.0);
	let v = select(textureSampleLevel(cr, smp, chroma, 0.0).r, c.g, conv.interleaved == 1u);
	let yuv = vec3f(y, c.r, v);
	// The conversion gives encoded values, as the browser's own copy of a frame does, which the sliders work on.
	let rgb = clamp(
		vec3f(dot(conv.r.xyz, yuv) + conv.r.w, dot(conv.g.xyz, yuv) + conv.g.w, dot(conv.b.xyz, yuv) + conv.b.w),
		vec3f(0.0),
		vec3f(1.0),
	);
	return vec4f(adjusted(rgb), 1.0);
}
