/**
 * What a renderer declares its GPU work with (`docs/design/renderer.md` §2.1): TypeGPU's data schemas, vertex layouts
 * and stage shells, and pipelines made here. This folder is the only one that imports `typegpu` (an oxlint rule,
 * `frontend/.oxlintrc.json`), so a release of it that breaks something breaks it here.
 *
 * A pipeline is made on the device's root (`root.createRenderPipeline`), named for its shader module (`<name> - Shader`),
 * compiled when it is built rather than at its first draw (at once, or off the frame: `pipelines.ts`), and kept with the
 * device. What its shaders read is a bind group layout's entries (`bindGroupLayout`, named in a body through `bound`),
 * never a buffer or texture of its own, so one pipeline serves every canvas that draws with it, each through a bind
 * group of its own.
 *
 * Every shader body is WGSL in a `.wgsl` file of its own beside its renderer, and every one of them is in one registry:
 * each package that draws, and the app, puts its own files in (`shaderSet`, its `import.meta.glob` over them as text), and
 * a pipeline takes its bodies from its set by name (`wgsl`),
 * never from a file of its own, so the browser suite can ask the app for every shader there is and compile each
 * (`programs.ts`). Nothing is generated or fetched at run time. A stage's body is its block alone; TypeGPU writes its signature from the shell's schemas, and
 * a helper function's file starts at its parameter list. TypeGPU puts each external (`u`, `view`, `in`) in place by its
 * name wherever the name stands, a comment included, so a comment in a body names none of them.
 */
import { d, tgpu, type TgpuBindGroupLayout, type TgpuLayoutEntry } from 'typegpu';

export { d };
export type {
	TgpuReadonly as ReadonlyBuffer,
	TgpuRenderPipeline as RenderPipeline,
	TgpuRoot as Root,
	TgpuUniform as Uniform,
} from 'typegpu';

/** A bind group layout: the entries a pipeline's shaders read, each filled by a renderer's own bind group. */
export const bindGroupLayout = tgpu.bindGroupLayout;

/**
 * The entries of `layout` as a shader body's externals, each by its key, with `also` beside them:
 * `$uses(bound(layout, { toClip }))`. An entry is named only while TypeGPU resolves the body (in any other moment its
 * value is the GPU's, and asking for it throws), so each is a getter it reads then.
 */
export function bound<E extends Record<string, TgpuLayoutEntry | null>>(
	layout: TgpuBindGroupLayout<E>,
	also: Record<string, unknown> = {},
): Record<string, unknown> {
	const externals: Record<string, unknown> = { ...also };
	const entries = layout.$ as Record<string, unknown>;
	for (const key of Object.keys(layout.entries))
		Object.defineProperty(externals, key, { enumerable: true, get: () => entries[key] });
	return externals;
}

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

/** Every shader the page's renderers draw with, by its set's name and its path in that set (`atlas/atlas-points.vertex`). */
const SHADERS = new Map<string, string>();

/** The names of every shader in the registry. */
export function shaderNames(): string[] {
	return [...SHADERS.keys()];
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

/**
 * Put the shaders of `set` in the registry: its files as text, from its own `import.meta.glob` (a glob never reaches another
 * package's), asked by a module in the folder that holds them all, since Vite writes each path from the module that asks.
 * Each is named by that path without the extension. Returns how the set's pipelines take a body by its name; a name the
 * set lacks is an error.
 */
export function shaderSet(
	set: string,
	files: Readonly<Record<string, string>>,
): (name: string) => string {
	for (const [path, source] of Object.entries(files))
		SHADERS.set(`${set}/${path.slice('./'.length, -'.wgsl'.length)}`, source);
	return (name) => {
		const full = `${set}/${name}`;
		const source = SHADERS.get(full);
		if (source === undefined) throw new Error(`no shader named ${full}`);
		for (const seen of taken) seen(full);
		return source;
	};
}
