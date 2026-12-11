/**
 * A decoded frame's planes, copied as they are (`docs/design/renderer.md` §4.2): which frames take that copy, and the
 * conversion the picture's shader makes of their samples. Pure.
 *
 * A frame the software decoder makes lives in memory; the browser's own copy of it to a texture
 * (`copyExternalImageToTexture`) converts it to RGBA in the GPU process, measured at about 17 ms a 4K frame on an NVIDIA
 * GPU in Chromium 159, past an animation frame. Its planes, read with `VideoFrame.copyTo` and written to `r8unorm`
 * textures, took about 2.6 ms, and the shader converts them as it draws.
 */

/** How a frame's planes are laid out: Y, U and V each its own (I420), or Y and interleaved U and V (NV12). */
export type PlaneLayout = 'i420' | 'nv12';

/** What decides a frame's copy, read off a `VideoFrame`. */
export interface FrameShape {
	readonly format: VideoPixelFormat | null;
	readonly visible: { readonly width: number; readonly height: number } | null;
	readonly display: { readonly width: number; readonly height: number };
	readonly colorSpace: {
		readonly matrix: string | null;
		readonly primaries: string | null;
		readonly transfer: string | null;
	};
}

/** The shape of `frame`. */
export const shapeOf = (frame: VideoFrame): FrameShape => ({
	format: frame.format,
	visible: frame.visibleRect,
	display: { width: frame.displayWidth, height: frame.displayHeight },
	colorSpace: {
		matrix: frame.colorSpace.matrix,
		primaries: frame.colorSpace.primaries,
		transfer: frame.colorSpace.transfer,
	},
});

/** The primaries and transfers the planes' conversion draws as the browser's copy does: Rec. 709's and BT.601's, whose
 *  primaries the sRGB canvas shares or comes within a hair of, and their SDR curves. Any other (BT.2020's or P3's
 *  primaries, PQ, HLG) needs a conversion of the colours themselves the shader does not make. None named is taken as
 *  these. */
const PRIMARIES = new Set<string | null>([null, 'bt709', 'bt470bg', 'smpte170m']);
const TRANSFERS = new Set<string | null>([null, 'bt709', 'smpte170m', 'iec61966-2-1']);

/**
 * How `shape`'s planes are copied for a film shown at `size`, or null to leave it to the browser's copy. Only 8-bit
 * 4:2:0 without alpha is copied as planes: the formats a software decoder gives for the files the canvas reads. A frame
 * on the GPU has no format; one shown at another size than it is coded has no square texels, which the picture's
 * texel grid assumes; one not the film's size has no slot of its size; and one whose colours are not SDR Rec. 709's or
 * BT.601's, or whose matrix is RGB, has colours the conversion does not make (`PRIMARIES`, `TRANSFERS`).
 */
export function planeLayout(
	shape: FrameShape,
	size: { readonly width: number; readonly height: number },
): PlaneLayout | null {
	const layout = shape.format === 'I420' ? 'i420' : shape.format === 'NV12' ? 'nv12' : null;
	const v = shape.visible;
	if (layout === null || v === null) return null;
	const space = shape.colorSpace;
	if (!PRIMARIES.has(space.primaries) || !TRANSFERS.has(space.transfer) || space.matrix === 'rgb')
		return null;
	if (v.width !== shape.display.width || v.height !== shape.display.height) return null;
	if (v.width !== size.width || v.height !== size.height) return null;
	return layout;
}

/** The planes' sizes: luma the frame's, chroma half of it, rounded up. */
export const chromaSize = (width: number, height: number): [number, number] => [
	Math.ceil(width / 2),
	Math.ceil(height / 2),
];

/** Bytes a frame of `width` × `height` holds in a slot: 1.5 a pixel as planes, 4 as RGBA. */
export const slotBytes = (width: number, height: number, planes: boolean): number => {
	if (!planes) return width * height * 4;
	const [cw, ch] = chromaSize(width, height);
	return width * height + 2 * cw * ch;
};

/** Luma's red and blue weights by matrix (H.273's `MatrixCoefficients`, as WebCodecs names them). */
const WEIGHTS: Record<string, [number, number]> = {
	bt709: [0.2126, 0.0722],
	bt470bg: [0.299, 0.114],
	smpte170m: [0.299, 0.114],
	'bt2020-ncl': [0.2627, 0.0593],
};

/**
 * The conversion of samples (Y, U, V, each 0 to 1 as an `unorm` texture reads it) to encoded RGB, as three rows
 * `[y, u, v, offset]`: `r = row · (y, u, v) + offset`. A frame naming no matrix or no range is taken as BT.601 limited
 * range, as Chromium's own copy takes it (`film.spec.ts` compares the two on the suite's films); a matrix this does not
 * know is BT.709.
 */
export function yuvToRgb(
	matrix: string | null,
	fullRange: boolean | null,
): { rows: [number, number, number, number][] } {
	const [kr, kb] = WEIGHTS[matrix ?? 'smpte170m'] ?? WEIGHTS.bt709!;
	const kg = 1 - kr - kb;
	const full = fullRange === true;
	const ys = full ? 1 : 255 / 219;
	const cs = full ? 1 : 255 / 224;
	const yo = full ? 0 : 16 / 255;
	const co = 128 / 255;
	const cr = 2 * (1 - kr) * cs;
	const cb = 2 * (1 - kb) * cs;
	const gu = ((2 * kb * (1 - kb)) / kg) * cs;
	const gv = ((2 * kr * (1 - kr)) / kg) * cs;
	const m: [number, number, number][] = [
		[ys, 0, cr],
		[ys, -gu, -gv],
		[ys, cb, 0],
	];
	return { rows: m.map(([a, b, c]) => [a, b, c, -(a * yo + b * co + c * co)]) };
}
