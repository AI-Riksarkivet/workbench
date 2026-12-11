{
	// The ruler's ticks and the waveform, a device column at a time. Every edge is a hard one, decided at the
	// fragment's centre; colours are composed premultiplied, back to front.
	let dpr = view.resolution.x / view.size.x;
	let column = u32(max(in.px.x, 0.0));
	let y = in.px.y / dpr;
	var colour = vec4f(0.0);

	// A tick where a whole step of the ruler falls within half a CSS pixel of the column's middle.
	if (y >= ax.ruler - 6.0 && y < ax.ruler) {
		let at = ax.tickPhase + (f32(column) + 0.5) * ax.tickScale;
		let reach = 0.5 * dpr * ax.tickScale;
		if (floor(at + reach) > floor(at - reach)) {
			colour = vec4f(ax.tick.rgb * ax.tick.a, ax.tick.a);
		}
	}

	if (ax.waveHeight > 0.0 && y >= ax.waveTop && y < ax.waveTop + ax.waveHeight) {
		let mid = ax.waveTop + ax.waveHeight * 0.5;
		let amp = ax.waveHeight * 0.5 - 1.0;
		// The column counted from the recording's start: it holds the positions [j × q, (j + 1) × q), as 1/65,536ths
		// of a bucket, a product of two 32-bit numbers kept as two words.
		let j = ax.first + column;
		if (j < ax.dataEnd) {
			let q = ax.bucketsQ;
			let a0 = j & 0xffffu;
			let a1 = j >> 16u;
			let b0 = q & 0xffffu;
			let b1 = q >> 16u;
			let p00 = a0 * b0;
			let p01 = a0 * b1;
			let p10 = a1 * b0;
			let carry = (p00 >> 16u) + (p01 & 0xffffu) + (p10 & 0xffffu);
			let fromLow = (p00 & 0xffffu) | (carry << 16u);
			let fromHigh = a1 * b1 + (p01 >> 16u) + (p10 >> 16u) + (carry >> 16u);
			// Its last position: the next column's first, less one.
			let sum = fromLow + q;
			let toLow = sum - 1u;
			let toHigh = fromHigh + select(0u, 1u, sum < fromLow) - select(0u, 1u, sum == 0u);
			// Its middle, which alone decides what it shows where buckets are drawn as steps.
			let middleLow = fromLow + (q >> 1u);
			let middleHigh = fromHigh + select(0u, 1u, middleLow < fromLow);

			// The drawn bucket is 2^level base buckets wide, or three of those: found by a shift, anchored at the
			// recording's start. A column that straddles two drawn buckets takes the larger of the two whole ones;
			// drawn as steps (a bucket some columns wide), a column shows the one bucket that holds its middle, so a step is
			// as wide as its bucket and ends where the bucket does.
			let shift = 16u + ax.level;
			let held = ax.levels[ax.level];
			var neg = 0u;
			var pos = 0u;
			var rms = 0u;
			let stepped = ax.steps == 1u;
			for (var n = 0u; n < select(2u, 1u, stepped); n = n + 1u) {
				let low = select(select(fromLow, toLow, n == 1u), middleLow, stepped);
				let high = select(select(fromHigh, toHigh, n == 1u), middleHigh, stepped);
				var m = 0u;
				if (shift >= 32u) {
					m = high >> (shift - 32u);
				} else {
					m = (low >> shift) | (high << (32u - shift));
				}
				var parts = 1u;
				var begin = m;
				if (ax.triple == 1u) {
					parts = 3u;
					begin = (m / 3u) * 3u;
				}
				// Three buckets join as two do when the levels are built: the larger of each peak, and the level of
				// their mean power.
				var power = 0.0;
				var joined = 0u;
				var level = 0u;
				for (var s = 0u; s < parts; s = s + 1u) {
					let i = begin + s;
					if (i >= held.y) { continue; }
					let texel = held.x + i;
					let l = textureLoad(peaks, vec2u(texel % 4096u, texel / 4096u), 0);
					neg = max(neg, l.r);
					pos = max(pos, l.g);
					level = l.b;
					if (l.b > 0u) {
						power = power + pow(10.0, ax.floorDb * (1.0 - f32(l.b) / 255.0) / 10.0);
					}
					joined = joined + 1u;
				}
				if (joined > 1u) {
					level = 0u;
					if (power > 0.0) {
						let db = 10.0 * log(power / f32(joined)) / log(10.0);
						level = u32(clamp(round(255.0 * (1.0 - db / ax.floorDb)), 0.0, 255.0));
					}
				}
				rms = max(rms, level);
			}
			// Each level is the fraction of half the lane it reaches from the zero line.
			let up = f32(pos) / 255.0 * amp;
			let down = f32(neg) / 255.0 * amp;
			if (y >= mid - up && y < mid + down) {
				colour = vec4f(ax.wave.rgb * ax.wave.a, ax.wave.a);
			}
			let reach = f32(rms) / 255.0 * amp;
			if (rms > 0u && y >= mid - reach && y < mid + reach) {
				colour = vec4f(ax.waveRms.rgb * ax.waveRms.a, ax.waveRms.a) + colour * (1.0 - ax.waveRms.a);
			}
		} else if (j < ax.cutTo) {
			// What the decode did not reach is shaded, so a waveform cut short never reads as silence.
			colour = vec4f(ax.waveCut.rgb * ax.waveCut.a, ax.waveCut.a);
		}
		// The zero line is the one row of CSS pixels that holds the lane's middle: whole rows compared, so a fragment whose
		// centre lies on the middle is on one side of it at every column.
		if (floor(y) == floor(mid)) {
			colour = vec4f(ax.baseline.rgb * ax.baseline.a, ax.baseline.a) + colour * (1.0 - ax.baseline.a);
		}
	}
	return colour;
}
