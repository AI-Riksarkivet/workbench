/**
 * How many of a legend's entries stand on whole lines, the rest folded behind one entry that counts them: `widths` laid
 * in order into at most `lines` lines `room` wide, `gap` apart, the last line keeping `more` for the folded ones' entry
 * where there are any, as there are when `past` says more entries follow these. At least the first is shown.
 */
export function wholeLines(
	widths: readonly number[],
	{
		room,
		more,
		gap,
		lines,
		past = false,
	}: { room: number; more: number; gap: number; lines: number; past?: boolean },
): number {
	const fits = (ending: readonly number[]): boolean => {
		let line = 1;
		let used = 0;
		for (const width of ending) {
			const next = used === 0 ? width : used + gap + width;
			if (next <= room) used = next;
			else {
				line += 1;
				used = width;
			}
		}
		return line <= lines;
	};
	if (!past && fits(widths)) return widths.length;
	let shown = past ? widths.length : widths.length - 1;
	while (shown > 1 && !fits([...widths.slice(0, shown), more])) shown -= 1;
	return Math.max(1, shown);
}
