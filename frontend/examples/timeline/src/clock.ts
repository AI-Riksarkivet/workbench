import { secondsOf, type TimeBase } from '@workbench/timeline/time-base';

/** A unit of `base` as seconds, to the hundredth. */
export const clock = (unit: number, base: TimeBase): string =>
	`${secondsOf(unit, base).toFixed(2)} s`;
