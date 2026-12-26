/** Columns whose sent type is not the one they are read as. */
import type { Vector } from 'apache-arrow';

/** One axis of an answer's points: float32, or the float16 sent where that holds them closely enough, whose
 *  bits are decoded. */
export function axisColumn(vec: Vector | null): Float32Array {
	if (vec === null) return new Float32Array();
	const sent: Float32Array | Uint16Array = vec.toArray();
	return sent instanceof Uint16Array ? f16ToF32(sent) : sent;
}

function f16ToF32(bits: Uint16Array): Float32Array {
	const out = new Float32Array(bits.length);
	for (let i = 0; i < bits.length; i++) {
		const h = bits[i]!;
		const expo = (h & 0x7c00) >> 10;
		const sigf = (h & 0x03ff) / 1024;
		const sign = (h & 0x8000) === 0 ? 1 : -1;
		if (expo === 0x1f) out[i] = sign * (sigf ? Number.NaN : Infinity);
		else if (expo === 0x00) out[i] = sign * (sigf ? 6.103515625e-5 * sigf : 0);
		else out[i] = sign * 2 ** (expo - 15) * (1 + sigf);
	}
	return out;
}
