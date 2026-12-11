import { describe, expect, it } from 'vitest';
import { bindGroupLayout, bound, d } from './shaders.ts';

describe('bound', () => {
	const view = bindGroupLayout({ size: { uniform: d.vec2f } });
	const other = bindGroupLayout({ size: { uniform: d.f32 }, smp: { sampler: 'filtering' } });

	it('names each entry of several layouts beside what it is given', () => {
		const names = Object.keys(
			bound([view, bindGroupLayout({ smp: { sampler: 'filtering' } })], { f: 1 }),
		);
		expect(names.sort()).toEqual(['f', 'size', 'smp']);
	});

	it('refuses, by name, a key two layouts both hold, or a layout and what it is given beside them', () => {
		expect(() => bound([view, other])).toThrow("the external 'size' is named twice");
		expect(() => bound(view, { size: 1 })).toThrow("the external 'size' is named twice");
	});
});
