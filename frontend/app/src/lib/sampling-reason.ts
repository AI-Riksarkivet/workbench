/**
 * Why one item stands where it does: the model's doubt (0..1), or its distance from the nearest labelled item. The
 * same words where items are proposed for a project and where a project's lists say why an item came next.
 */
export function reasonText(kind: 'least_sure' | 'least_alike', score: number): string {
	return kind === 'least_sure'
		? `Least sure · doubt ${score.toFixed(2)}`
		: `Least alike · ${score.toFixed(2)}`;
}
