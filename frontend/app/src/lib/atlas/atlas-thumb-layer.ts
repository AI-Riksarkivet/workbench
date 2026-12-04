/**
 * The atlas's pictures, drawn (#45): a second pipeline of the scatter's renderer, on the scatter's root and camera,
 * drawing one textured quad per laid-out cell over the dots. Every picture is a layer of ONE texture array of
 * {@link TILE_CAP} tiles of {@link TILE_PX} texels, made when the switch goes on and destroyed when it goes off, so
 * the GPU memory the pictures take is fixed whatever the dataset. A quad reads its point's state as a dot does (a
 * dimmed one at the dimmed opacity, noise at the noise opacity, a hidden one not at all), is framed in its point's
 * colour, and carries the number of points it stands for, drawn from a digit strip made once.
 */
import {
	d,
	tgpu,
	type TgpuRenderPass,
	type TgpuRenderPipeline,
	type TgpuRoot,
	type TgpuUniform,
} from 'typegpu';
import { vertexBufferFor, writeVertices, type VertexBuffer } from '#lib/gpu/webgpu.ts';
import { TILE_CAP, TILE_PX } from './atlas-thumbs.ts';
import { ScatterUniforms } from './scatter-uniforms.ts';

/** One quad: its centre and half extent in data units, its tile and the part of it the picture fills, its point's
 *  state and colour, and the count its cell stands for. */
const ThumbInstance = d.unstruct({
	center: d.float32x2,
	half: d.float32x2,
	uvMax: d.float32x2,
	tile: d.uint32,
	state: d.uint32,
	count: d.uint32,
	rgb: d.unorm8x4,
});
const thumbLayout = tgpu.vertexLayout(d.disarrayOf(ThumbInstance), 'instance');
/** Bytes of one instance, as `ThumbInstance` packs them (no padding in an unstruct). */
const STRIDE = 40;

const ThumbUniforms = d.struct({
	glyph: d.vec2f, // one digit's cell in the strip, device px
	border: d.f32, // the frame's width, device px
});

/** A digit's cell and the frame's width, in css px. */
const GLYPH_W = 7;
const GLYPH_H = 12;
const BORDER = 1.5;

export interface DrawnThumb {
	x: number;
	y: number;
	halfX: number;
	halfY: number;
	tile: number;
	/** The share of the tile's width and height the picture fills. */
	uvW: number;
	uvH: number;
	state: number;
	count: number;
	rgb: readonly [number, number, number];
}

export class ThumbLayer {
	readonly #root: TgpuRoot;
	readonly #tiles;
	readonly #digits;
	readonly #thumbUniforms: TgpuUniform<typeof ThumbUniforms>;
	readonly #pipeline: TgpuRenderPipeline;
	#instances: VertexBuffer<typeof thumbLayout> | null = null;
	#count = 0;

	constructor(
		root: TgpuRoot,
		format: GPUTextureFormat,
		uniforms: TgpuUniform<typeof ScatterUniforms>,
		dpr: number,
	) {
		this.#root = root;
		this.#tiles = root
			.createTexture({ size: [TILE_PX, TILE_PX, TILE_CAP], format: 'rgba8unorm' })
			.$usage('sampled', 'render');
		const tilesView = this.#tiles.createView(d.texture2dArray(d.f32));
		const strip = digitStrip(dpr);
		this.#digits = root
			.createTexture({ size: [strip.width, strip.height], format: 'rgba8unorm' })
			.$usage('sampled', 'render');
		this.#digits.write(strip);
		const digitsView = this.#digits.createView(d.texture2d(d.f32));
		const sampler = root.createSampler({ magFilter: 'linear', minFilter: 'linear' });
		this.#thumbUniforms = root.createUniform(ThumbUniforms, {
			glyph: d.vec2f(strip.width / 10, strip.height),
			border: BORDER * dpr,
		});

		const vertex = tgpu.vertexFn({
			in: {
				vi: d.builtin.vertexIndex,
				iCenter: d.vec2f,
				iHalf: d.vec2f,
				iUv: d.vec2f,
				iTile: d.u32,
				iState: d.u32,
				iCount: d.u32,
				iRgb: d.vec4f,
			},
			out: {
				pos: d.builtin.position,
				local: d.vec2f, // 0..1 across the quad, y down
				size: d.vec2f, // the quad's size, device px
				uvMax: d.vec2f,
				rgb: d.vec3f,
				tile: d.interpolate('flat', d.u32),
				state: d.interpolate('flat', d.u32),
				count: d.interpolate('flat', d.u32),
			},
		}) /* wgsl */ `{
  var C = array<vec2f,6>(
    vec2f(-1.0,-1.0), vec2f(1.0,-1.0), vec2f(-1.0,1.0),
    vec2f(-1.0,1.0),  vec2f(1.0,-1.0), vec2f(1.0,1.0));
  let corner = C[in.vi];
  let half = in.iHalf * u.scale;
  let p = (in.iCenter - u.center) * u.scale + u.resolution * 0.5 + corner * half;
  let clip = (p / u.resolution) * 2.0 - vec2f(1.0, 1.0);
  return Out(vec4f(clip.x, -clip.y, 0.0, 1.0), corner * 0.5 + vec2f(0.5, 0.5), half * 2.0, in.iUv,
    in.iRgb.rgb, in.iTile, in.iState, in.iCount);
}`.$uses({ u: uniforms });

		const fragment = tgpu.fragmentFn({
			in: {
				local: d.vec2f,
				size: d.vec2f,
				uvMax: d.vec2f,
				rgb: d.vec3f,
				tile: d.interpolate('flat', d.u32),
				state: d.interpolate('flat', d.u32),
				count: d.interpolate('flat', d.u32),
			},
			out: d.vec4f,
		}) /* wgsl */ `{
  // The state's opacity, as a dot's: HIDDEN is never drawn, DIMMED and NOISE take their uniforms.
  if (in.state == 3u) { discard; }
  var a : f32 = 1.0;
  if (in.state == 2u) { a = u.filterAlpha; }
  else if (in.state == 1u) { a = u.noiseAlpha; }
  var rgb = textureSampleLevel(tiles, smp, in.local * in.uvMax, in.tile, 0.0).rgb;
  let px = in.local * in.size;
  let b = t.border;
  if (px.x < b || px.y < b || px.x > in.size.x - b || px.y > in.size.y - b) { rgb = in.rgb; }
  // The count, top right, on a dark plate: up to five digits from the strip, since a picture placed at its point
  // may take its neighbours' counts as well as its own cell's.
  if (in.count > 1u) {
    var n = 1u;
    var top = 10u;
    while (in.count >= top && n < 5u) { n = n + 1u; top = top * 10u; }
    let g = t.glyph;
    let pad = b;
    let plate = vec2f(f32(n) * g.x + 2.0 * pad, g.y + 2.0 * pad);
    let origin = vec2f(in.size.x - b - plate.x, b);
    let q = px - origin;
    if (q.x >= 0.0 && q.y >= 0.0 && q.x < plate.x && q.y < plate.y) {
      let gp = q - vec2f(pad, pad);
      var ink = 0.0;
      if (gp.x >= 0.0 && gp.y >= 0.0 && gp.x < f32(n) * g.x && gp.y < g.y) {
        let slot = u32(gp.x / g.x);
        var div = 1u;
        for (var k = slot + 1u; k < n; k = k + 1u) { div = div * 10u; }
        let digit = (in.count / div) % 10u;
        let within = vec2f(gp.x - f32(slot) * g.x, gp.y);
        let uv = vec2f((f32(digit) * g.x + within.x) / (10.0 * g.x), within.y / g.y);
        ink = textureSampleLevel(digits, smp, uv, 0.0).a;
      }
      rgb = mix(vec3f(0.06, 0.06, 0.08), vec3f(1.0, 1.0, 1.0), ink);
    }
  }
  return vec4f(rgb * a, a);
}`.$uses({
			u: uniforms,
			t: this.#thumbUniforms,
			tiles: tilesView,
			digits: digitsView,
			smp: sampler,
		});

		this.#pipeline = root.createRenderPipeline({
			attribs: {
				iCenter: thumbLayout.attrib.center,
				iHalf: thumbLayout.attrib.half,
				iUv: thumbLayout.attrib.uvMax,
				iTile: thumbLayout.attrib.tile,
				iState: thumbLayout.attrib.state,
				iCount: thumbLayout.attrib.count,
				iRgb: thumbLayout.attrib.rgb,
			},
			vertex,
			fragment,
			targets: {
				format,
				blend: {
					color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
					alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
				},
			},
			primitive: { topology: 'triangle-list' },
		});
		this.#pipeline.initSync();
	}

	/** Copy a decoded picture into `tile`; answers the share of the tile it fills. */
	upload(tile: number, bitmap: ImageBitmap): { uvW: number; uvH: number } {
		const width = Math.min(TILE_PX, bitmap.width);
		const height = Math.min(TILE_PX, bitmap.height);
		this.#tiles.write(bitmap, { origin: [0, 0, tile], size: [width, height], fit: 'clip' });
		return { uvW: width / TILE_PX, uvH: height / TILE_PX };
	}

	/** The quads to draw, written whole: at most `TILE_CAP` of them. */
	setInstances(list: readonly DrawnThumb[]): void {
		const n = Math.min(list.length, TILE_CAP);
		this.#count = n;
		this.#instances = vertexBufferFor(thumbLayout, this.#instances, TILE_CAP, (schema) =>
			this.#root.createBuffer(schema).$usage('vertex'),
		);
		if (n === 0) return;
		const bytes = new ArrayBuffer(n * STRIDE);
		const f32 = new Float32Array(bytes);
		const u32 = new Uint32Array(bytes);
		const u8 = new Uint8Array(bytes);
		for (let i = 0; i < n; i++) {
			const t = list[i]!;
			const w = (i * STRIDE) / 4;
			f32[w] = t.x;
			f32[w + 1] = t.y;
			f32[w + 2] = t.halfX;
			f32[w + 3] = t.halfY;
			f32[w + 4] = t.uvW;
			f32[w + 5] = t.uvH;
			u32[w + 6] = t.tile;
			u32[w + 7] = t.state;
			u32[w + 8] = t.count;
			const o = i * STRIDE + 36;
			u8[o] = t.rgb[0];
			u8[o + 1] = t.rgb[1];
			u8[o + 2] = t.rgb[2];
			u8[o + 3] = 255;
		}
		writeVertices(this.#root, this.#instances, u8);
	}

	get count(): number {
		return this.#count;
	}

	/** Draw the quads into `pass`, after the dots. */
	draw(pass: TgpuRenderPass): void {
		if (this.#count === 0 || !this.#instances) return;
		this.#pipeline.with(thumbLayout, this.#instances).with(pass).draw(6, this.#count);
	}

	destroy(): void {
		this.#instances?.destroy();
		this.#instances = null;
		this.#thumbUniforms.buffer.destroy();
		this.#tiles.destroy();
		this.#digits.destroy();
		this.#count = 0;
	}
}

/** The digits 0 to 9, white on transparent, each in a cell of its own, at the map's device pixel ratio. */
function digitStrip(dpr: number): OffscreenCanvas {
	const gw = Math.ceil(GLYPH_W * dpr);
	const gh = Math.ceil(GLYPH_H * dpr);
	const canvas = new OffscreenCanvas(gw * 10, gh);
	const ctx = canvas.getContext('2d');
	if (ctx) {
		ctx.fillStyle = '#fff';
		ctx.font = `600 ${Math.round(10.5 * dpr)}px ui-sans-serif, system-ui, sans-serif`;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		for (let digit = 0; digit < 10; digit++) {
			ctx.fillText(String(digit), digit * gw + gw / 2, gh / 2 + 0.5 * dpr);
		}
	}
	return canvas;
}
