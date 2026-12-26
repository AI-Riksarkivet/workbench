/**
 * Every render pipeline the app draws with, built and compiled on the app's device in one call (`docs/design/renderer.md`
 * §6.1 item 8), for the browser suite's shader test: no shader can land that it does not compile.
 *
 * A renderer declares its pipelines in a `*.pipeline.ts` module beside it, which exports `program` (`pipelines.ts`): the
 * renderer draws with what `program.build` makes, once per device. `checkShaders` builds every program it is handed (each
 * package that draws lists its own by a glob, and the app hands them all over) afresh, outside the device's cache, and answers for every shader in the registry (`shaders.ts`): how many
 * shader modules the builds that took it made, and every error and warning the browser's compiler gave those modules.
 * A shader no pipeline takes is in no module, so it is reported, not passed over. A pipeline reads its resources through
 * a bind group layout, so a build makes no buffer, texture or sampler, and leaves nothing on the device but the
 * pipeline and its modules, which the device keeps until it goes.
 *
 * Loaded only by the browser suite's hooks (`test-hooks.ts`), which no production build carries.
 */
import { acquireGpu } from './host.ts';
import type { Program } from './pipelines.ts';
import { noteShaders, shaderNames } from './shaders.ts';

/** One shader of the registry: the modules it was compiled into, and the compiler's errors and warnings on them. */
export interface ShaderReport {
	name: string;
	modules: number;
	messages: string[];
}

export interface ShaderCheck {
	/** Every shader in the registry, and every one asked about that is not in it. */
	shaders: ShaderReport[];
	/** Validation errors the builds raised, and a build that threw (a pipeline whose module did not compile is one). */
	errors: string[];
}

/** This package's own programs. */
const OWN = Object.values(
	import.meta.glob<Program<unknown>>('../**/*.pipeline.ts', { import: 'program', eager: true }),
);

/** Build every one of `programs`, and this package's own, on the app's device and compile every shader module they
 *  make. A shader of `files` no package put in the registry is reported with no module. */
export async function checkShaders(
	programs: readonly Program<unknown>[],
	files: readonly string[] = [],
): Promise<ShaderCheck> {
	const gpu = await acquireGpu();
	if ('reason' in gpu) throw new Error(gpu.reason);
	const { device, root, format } = gpu;
	const builds: { taken: Set<string>; modules: GPUShaderModule[] }[] = [];
	const errors: string[] = [];
	const createShaderModule = device.createShaderModule;
	device.pushErrorScope('validation');
	try {
		for (const program of [...OWN, ...programs]) {
			const build = { taken: new Set<string>(), modules: [] as GPUShaderModule[] };
			builds.push(build);
			// Covered on this one device for this build alone, and shown through again after.
			device.createShaderModule = (descriptor: GPUShaderModuleDescriptor) => {
				const module = createShaderModule.call(device, descriptor);
				build.modules.push(module);
				return module;
			};
			try {
				noteShaders(
					(name) => build.taken.add(name),
					() => program.build({ root, format }, (pipeline) => pipeline.initSync()),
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
	const reports = new Map<string, ShaderReport>(
		[...shaderNames(), ...files].map((name) => [name, { name, modules: 0, messages: [] }]),
	);
	for (const { taken, modules } of builds) {
		const messages = (await Promise.all(modules.map((m) => m.getCompilationInfo()))).flatMap(
			(info) =>
				info.messages
					.filter((m) => m.type === 'error' || m.type === 'warning')
					.map((m) => `${m.type} ${m.lineNum}:${m.linePos} ${m.message}`),
		);
		for (const name of taken) {
			const report = reports.get(name);
			if (!report) continue;
			report.modules += modules.length;
			report.messages.push(...messages);
		}
	}
	return { shaders: [...reports.values()], errors };
}
