/**
 * What a renderer declares its GPU work with (`docs/design/renderer.md` §2.1): TypeGPU's data schemas, vertex layouts
 * and stage shells, and pipelines made here. This folder is the only one that imports `typegpu` (an oxlint rule,
 * `frontend/.oxlintrc.json`), so a release of it that breaks something breaks it here.
 *
 * A pipeline is made on the device's root (`root.createRenderPipeline`), named for its shader module (`<name> - Shader`,
 * which the browser suite's shader test lists), and built at once (`initSync`) rather than at its first draw.
 *
 * Every shader body is WGSL in a `.wgsl` file of its own beside its renderer, and every one of them is in one registry
 * (`SHADERS`, Vite's `import.meta.glob` over `src/lib`, as text): a pipeline takes its bodies from it by name (`wgsl`),
 * never from a file of its own, so the browser suite can ask the app for every shader there is and compile each
 * (`programs.ts`). Nothing is generated or fetched at run time. A stage's body is its block alone; TypeGPU writes its signature from the shell's schemas, and
 * a helper function's file starts at its parameter list. TypeGPU puts each external (`u`, `view`, `in`) in place by its
 * name wherever the name stands, a comment included, so a comment in a body names none of them.
 */
import { d, tgpu } from 'typegpu';

export { d };
export type {
	TgpuReadonly as ReadonlyBuffer,
	TgpuRenderPipeline as RenderPipeline,
	TgpuRoot as Root,
	TgpuUniform as Uniform,
} from 'typegpu';

/** A vertex layout: one array of `T` a draw steps through per instance or per vertex. */
export const vertexLayout = tgpu.vertexLayout;
/** A vertex stage's shell: its inputs and outputs, called with its WGSL body. */
export const vertexFn = tgpu.vertexFn;
/** A fragment stage's shell, called with its WGSL body. */
export const fragmentFn = tgpu.fragmentFn;
/** A WGSL helper function's shell: its argument types and return type, called with its WGSL. */
export const wgslFn = tgpu.fn;

/** A colour target of `format` that blends premultiplied colour over what is drawn: how every surface blends (its
 *  canvas is configured `premultiplied`). */
export function premultipliedTarget(format: GPUTextureFormat) {
	return {
		format,
		blend: {
			color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
			alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
		},
	} as const;
}

/** Every `.wgsl` file under `src/lib`, by its path from `src/lib` without the extension (`atlas/atlas-points.vertex`). */
const SHADERS: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries(
		import.meta.glob<string>('/src/lib/**/*.wgsl', {
			query: '?raw',
			import: 'default',
			eager: true,
		}),
	).map(([path, source]) => [path.slice('/src/lib/'.length, -'.wgsl'.length), source]),
);

/** The names of every shader in the registry. */
export function shaderNames(): string[] {
	return Object.keys(SHADERS);
}

/** Watchers told of each shader a pipeline takes (`programs.ts` notes which a build used). */
const taken = new Set<(name: string) => void>();

/** Call `seen` with the name of every shader taken while `work` runs. */
export function noteShaders<T>(seen: (name: string) => void, work: () => T): T {
	taken.add(seen);
	try {
		return work();
	} finally {
		taken.delete(seen);
	}
}

/** The WGSL of the shader `name` (its path from `src/lib`, no extension); a name the registry lacks is an error. */
export function wgsl(name: string): string {
	const source = SHADERS[name];
	if (source === undefined) throw new Error(`no shader named ${name} under src/lib`);
	for (const seen of taken) seen(name);
	return source;
}
