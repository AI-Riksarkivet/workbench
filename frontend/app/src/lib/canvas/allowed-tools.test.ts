/**
 * The rail offers only what the task will accept.
 *
 * With every tool offered whatever the task declares, an annotator would draw a polygon in a
 * bbox-only task and learn at SUBMIT, after the work, from a 409 naming a rule the UI never showed.
 * Declining to offer the tool teaches; the 409 stays as the backstop for any caller that is not
 * this canvas.
 *
 * The two sides also speak different vocabularies — the task declares canonical shape types
 * (`bbox`, `polyline`) and the engine names tools after what they draw (`rect`, `line`) — so the
 * mapping is the load-bearing part, and it is one-to-many: `polygon` is reachable from the polygon,
 * magnetic, brush and pencil tools alike.
 */

import { describe, expect, it } from 'vitest';

import { engineToolsFor } from '@workbench/labeling/shape-types';
import { TOOL_DEFS, offeredTools } from './tool-defs.ts';

/** The rail of a canvas that may draw over a still image, on a task permitting `allowed`. */
function railFor(allowed: string[]): string[] {
	return offeredTools({
		canDraw: true,
		cvCapable: true,
		allowedTools: engineToolsFor(allowed),
	}).map((t) => t.tool);
}

describe('a task restricts the rail', () => {
	it('a bbox-only task hides every other drawing tool too', () => {
		const rail = railFor(['bbox']);
		for (const hidden of ['polygon', 'point', 'line', 'pencil', 'magnetic', 'brush']) {
			expect(rail, `${hidden} survives a bbox-only restriction`).not.toContain(hidden);
		}
	});

	it('navigation tools are never hidden by a restriction', () => {
		// select/pan/lasso do not COMMIT a shape, so no task rule should ever remove them — a rail
		// without select is unusable regardless of what the task permits.
		const rail = railFor(['bbox']);
		expect(rail).toContain('select');
		expect(rail).toContain('pan');
		expect(rail).toContain('lasso');
	});

	it('maps canonical shape types onto the ENGINE tool names', () => {
		// The seam that made the whole thing broken in the first place: the task says `polyline`,
		// the engine's tool is called `line`.
		expect(railFor(['polyline'])).toContain('line');
		expect(railFor(['keypoint'])).toContain('point');
		expect(railFor(['bbox'])).toContain('rect');
	});

	it('offers EVERY tool that can produce a permitted shape', () => {
		// One-to-many: hiding magnetic/brush/pencil from a polygon task would read as three broken
		// buttons rather than one honest constraint.
		const rail = railFor(['polygon']);
		for (const tool of ['polygon', 'magnetic', 'brush', 'pencil']) {
			expect(rail, `${tool} also commits a polygon and should be offered`).toContain(tool);
		}
	});

	it('an unconstrained task offers everything', () => {
		// The ad-hoc canvas (no task) must be unchanged by this feature.
		expect(engineToolsFor([])).toBeNull();
		expect(railFor([])).toEqual(TOOL_DEFS.map((t) => t.tool));
	});

	it('a canvas that may not draw offers only the tools that draw nothing, and the corner tool needs a still image', () => {
		const viewing = offeredTools({ canDraw: false, cvCapable: true, allowedTools: null });
		expect(viewing.map((t) => t.tool)).toEqual(['select', 'pan']);
		const overVideo = offeredTools({ canDraw: true, cvCapable: false, allowedTools: null });
		expect(overVideo.map((t) => t.tool)).not.toContain('magnetic');
		expect(overVideo).toHaveLength(TOOL_DEFS.length - 1);
	});

	it('a task permitting only non-drawable types does not present an empty rail', () => {
		// A tag-only classification task has nothing to draw. Hiding every tool would read as a
		// broken canvas rather than a task that simply is not about drawing.
		expect(engineToolsFor(['tag'])).toBeNull();
	});
});
