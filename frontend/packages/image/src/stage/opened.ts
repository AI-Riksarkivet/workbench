/** The stages open on the page, told to whoever listens: nobody, until a suite's hooks do (`test-hooks.ts`). */
import type { ImageView } from './ImageView.ts';

type Heard = (stage: ImageView) => () => void;
let heard: Heard | null = null;

/** Have `listener` told of each stage as it opens; what it returns runs as that stage closes. */
export function listenForStages(listener: Heard): void {
	heard = listener;
}

/** A stage opened; what is returned says that it closed. */
export const tellOpened = (stage: ImageView): (() => void) => heard?.(stage) ?? (() => {});
