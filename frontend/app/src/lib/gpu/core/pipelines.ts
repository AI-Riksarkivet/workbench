/**
 * Every renderer's pipelines are built once on the app's device and kept with it (`docs/design/renderer.md` §2.3): a
 * canvas opened again, a second canvas of the same kind and a canvas popped out into a window of its own all draw with
 * the pipelines, and so the shader modules, made the first time. They are made again only on the device made after a
 * loss, since the cache is keyed by the device's root and goes with it.
 *
 * A pipeline holds no resource of its own: what it reads is named by a bind group layout (`shaders.ts` `bound`), and
 * each renderer fills that layout with its own uniforms, textures and the surface's view in a bind group of its own.
 */
import type { TgpuRoot } from 'typegpu';

/** What a pipeline is made on: the device's root and the format every surface's canvas is configured with. */
export interface PipelineGpu {
	readonly root: TgpuRoot;
	readonly format: GPUTextureFormat;
}

/** A renderer's pipelines, declared in its `*.pipeline.ts` (which exports it as `program`) and built by `build`. */
export interface Program<P> {
	readonly name: string;
	build(gpu: PipelineGpu): P;
}

const built = new WeakMap<TgpuRoot, Map<Program<unknown>, unknown>>();

/** `program`'s pipelines on the device `gpu` is on: built on the first ask, the same on every later one. */
export function pipelinesOf<P>(gpu: PipelineGpu, program: Program<P>): P {
	let onDevice = built.get(gpu.root);
	if (!onDevice) {
		onDevice = new Map();
		built.set(gpu.root, onDevice);
	}
	if (onDevice.has(program)) return onDevice.get(program) as P;
	const pipelines = program.build(gpu);
	onDevice.set(program, pipelines);
	return pipelines;
}
