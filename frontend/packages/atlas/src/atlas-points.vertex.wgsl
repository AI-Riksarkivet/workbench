{
	// The point’s index; the two bits above it are its state (`atlas-order.ts`).
	let index = in.iPoint & 0x3fffffffu;
	let state = in.iPoint >> 30u;
	let place = places[index];
	let rgb = unpack4x8unorm(colours[index]).rgb;
	// WebGPU has no point-size primitive: each point is an instanced quad, its corner from the vertex index, half a pixel
	// larger each way than the disc it holds, for the disc's feathered edge.
	var C = array<vec2f,6>(
		vec2f(-0.5,-0.5), vec2f(0.5,-0.5), vec2f(-0.5,0.5),
		vec2f(-0.5,0.5),  vec2f(0.5,-0.5), vec2f(0.5,0.5));
	let size = select(u.pointSize, u.litSize, state == 0u);
	let corner = C[in.vi] * (size + 1.0);
	// A dot whose cell draws a picture is left out: the picture stands for it. Its cell is found as the layout found
	// it (the same position over the same power-of-two side), and the quad is put outside the clip volume.
	if (cv.on == 1u) {
		let cell = floor(place / cv.side) - cv.origin;
		if (cell.x >= 0.0 && cell.y >= 0.0 && cell.x < f32(cv.cols) && cell.y < f32(cv.rows)) {
			let idx = u32(cell.y) * cv.cols + u32(cell.x);
			if (((bits[idx >> 5u] >> (idx & 31u)) & 1u) == 1u) {
				return Out(vec4f(2.0, 2.0, 0.0, 1.0), rgb, corner, 3u);
			}
		}
	}
	let screen = (place - u.center) * u.scale + view.resolution * 0.5;
	let p = screen + corner;
	let clip = (p / view.resolution) * 2.0 - vec2f(1.0, 1.0);
	// Flip Y: the screen is y-down.
	return Out(vec4f(clip.x, -clip.y, 0.0, 1.0), rgb, corner, state);
}
