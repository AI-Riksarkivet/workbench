let context: CanvasRenderingContext2D | null = null;

/** How wide `text` is in the page's own face at `size` pixels, in CSS pixels; one that cannot be measured fits nowhere. */
export function textWidth(text: string, size: number): number {
	context ??= document.createElement('canvas').getContext('2d');
	if (context === null) return Number.POSITIVE_INFINITY;
	context.font = `${size}px ${getComputedStyle(document.body).fontFamily}`;
	return context.measureText(text).width;
}
