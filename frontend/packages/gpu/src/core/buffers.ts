/**
 * Vertex buffers a renderer grows and writes. The schema and the layout stay TypeGPU's; the bytes go straight through
 * the device's queue.
 */
import {
	d,
	type StorageFlag,
	type TgpuBuffer,
	type TgpuRoot,
	type TgpuVertexLayout,
	type VertexFlag,
} from 'typegpu';

/** Upload `data` into a buffer (a vertex buffer, or a storage buffer a renderer holds) from byte `at` (its start by
 *  default), byte for byte, straight through the device's queue. TypeGPU's own `write` first copies into a host-side
 *  shadow the buffer then keeps for its lifetime, a second full-size copy of every per-point array and an extra copy on
 *  every upload. */
export function writeBytes(
	root: TgpuRoot,
	buffer: { readonly buffer: GPUBuffer },
	data: ArrayBufferView,
	at = 0,
): void {
	root.device.queue.writeBuffer(buffer.buffer, at, data.buffer, data.byteOffset, data.byteLength);
}

/** The vertex buffer a layout reads. */
export type VertexBuffer<L> =
	L extends TgpuVertexLayout<infer T> ? TgpuBuffer<T> & VertexFlag : never;

/** `data` in a vertex buffer of `layout` with room for `count` elements: `current` while it is large enough, else a new
 *  one (and `current` destroyed). A buffer only grows, so a recolour or a reposition writes into the one it has. */
export function vertexBufferWith<T extends d.WgslArray | d.Disarray>(
	root: TgpuRoot,
	layout: TgpuVertexLayout<T>,
	current: (TgpuBuffer<T> & VertexFlag) | null,
	count: number,
	data: ArrayBufferView,
): TgpuBuffer<T> & VertexFlag {
	// A GPU buffer is never empty: an empty one holds one element.
	const schema = layout.schemaForCount(Math.max(1, count));
	const fits = current !== null && d.sizeOf(current.dataType) >= d.sizeOf(schema);
	if (!fits) current?.destroy();
	const buffer = fits ? current : vertexBuffer(root, schema);
	if (data.byteLength > 0) writeBytes(root, buffer, data);
	return buffer;
}

/** A storage buffer of `T`s, which a shader reads by index. */
export type StorageBuffer<T extends d.AnyWgslData> = TgpuBuffer<d.WgslArray<T>> & StorageFlag;

/** `data` in a storage buffer with room for `count` of `element`: `current` while it is large enough, else a new one
 *  (and `current` destroyed), which a bind group must then be made for. */
export function storageBufferWith<T extends d.AnyWgslData>(
	root: TgpuRoot,
	element: T,
	current: StorageBuffer<T> | null,
	count: number,
	data: ArrayBufferView,
): StorageBuffer<T> {
	const schema = d.arrayOf(element, Math.max(1, count));
	const fits = current !== null && d.sizeOf(current.dataType) >= d.sizeOf(schema);
	if (!fits) current?.destroy();
	const buffer = fits
		? current
		: (root.createBuffer<d.AnyData>(schema).$usage('storage') as StorageBuffer<T>);
	if (data.byteLength > 0) writeBytes(root, buffer, data);
	return buffer;
}

/** A buffer of a vertex layout's own `schema`. TypeGPU's types say which schemas a vertex stage reads only of one named
 *  outright, never of a type parameter, so it is stated here: every layout's is. */
const vertexBuffer = <T extends d.WgslArray | d.Disarray>(root: TgpuRoot, schema: T) =>
	root.createBuffer<d.AnyData>(schema).$usage('vertex') as TgpuBuffer<T> & VertexFlag;
