/**
 * Every render pipeline the app draws with, built and compiled on the app's device in one call (`docs/design/renderer.md`
 * §6.1 item 8), for the browser suite's shader test: no shader can land that it does not compile.
 *
 * A renderer declares its pipelines in a `*.pipeline.ts` module beside it, which exports `program`: its name and a
 * `build` that makes them on a device with resources of their own. The renderer builds the same pipelines through the
 * same functions with its own resources. `checkShaders` builds every program found under `src/lib`, captures each
 * shader module the browser compiles and every validation error, and names every shader in the registry
 * (`shaders.ts`) no program took: one a pipeline never reaches is never compiled, so it is reported, not passed over.
 *
 * Loaded only when asked (`hooks.client.ts` imports it on demand), so no page carries it otherwise.
 */
import type { TgpuRenderPipeline, TgpuRoot, TgpuUniform } from 'typegpu';
import { acquireGpu } from './host.ts';
import { noteShaders, shaderNames } from './shaders.ts';
import { View } from './view.ts';

/** What a pipeline is made on: the device's root, the canvas's format and the surface's view. */
export interface PipelineGpu {
	readonly root: TgpuRoot;
	readonly format: GPUTextureFormat;
	readonly view: TgpuUniform<typeof View>;
}

/** A renderer's pipelines, made on `gpu` with resources of their own. */
export interface Program {
	readonly name: string;
	build(gpu: PipelineGpu): TgpuRenderPipeline[];
}

/** One compiled shader module: its label and the errors and warnings the browser's compiler gave. */
export interface CompiledShader {
	label: string;
	messages: string[];
}

export interface ShaderCheck {
	/** The programs built. */
	programs: string[];
	/** Every shader module the builds made, compiled. */
	compiled: CompiledShader[];
	/** Validation errors the builds raised (a pipeline whose module did not compile is one). */
	errors: string[];
	/** Shaders in the registry no program took: never compiled. */
	untaken: string[];
}

const PROGRAMS = Object.values(
	import.meta.glob<Program>('/src/lib/**/*.pipeline.ts', { import: 'program', eager: true }),
);

/** Build every program on the app's device and compile every shader module they make. */
export async function checkShaders(): Promise<ShaderCheck> {
	const gpu = await acquireGpu();
	if ('reason' in gpu) throw new Error(gpu.reason);
	const { device, root, format } = gpu;
	const view = root.createUniform(View);
	const made: { label: string; info: Promise<GPUCompilationInfo> }[] = [];
	const createShaderModule = device.createShaderModule;
	// Covered on this one device for the builds alone, and shown through again after.
	device.createShaderModule = (descriptor: GPUShaderModuleDescriptor) => {
		const module = createShaderModule.call(device, descriptor);
		made.push({ label: descriptor.label ?? '', info: module.getCompilationInfo() });
		return module;
	};
	const taken = new Set<string>();
	const errors: string[] = [];
	device.pushErrorScope('validation');
	try {
		for (const program of PROGRAMS) {
			try {
				noteShaders(
					(name) => taken.add(name),
					() => program.build({ root, format, view }),
				);
			} catch (error) {
				errors.push(`${program.name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	} finally {
		Reflect.deleteProperty(device, 'createShaderModule');
	}
	const scoped = await device.popErrorScope();
	if (scoped) errors.push(scoped.message);
	view.buffer.destroy();
	const compiled = await Promise.all(
		made.map(async ({ label, info }) => ({
			label,
			messages: (await info).messages
				.filter((m) => m.type === 'error' || m.type === 'warning')
				.map((m) => `${m.type} ${m.lineNum}:${m.linePos} ${m.message}`),
		})),
	);
	return {
		programs: PROGRAMS.map((program) => program.name),
		compiled,
		errors,
		untaken: shaderNames().filter((name) => !taken.has(name)),
	};
}
