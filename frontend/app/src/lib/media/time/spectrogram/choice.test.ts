import { describe, expect, it } from 'vitest';
import { keptChoice } from './choice.svelte.ts';
import { DEFAULT_LOOK } from './spectrogram.ts';

describe('the spectrogram choice a browser keeps', () => {
	it('is read back as kept, and is the default for what it does not hold or holds no valid value of', () => {
		const look = { map: 'viridis', floorDb: -70, ceilingDb: -20 };
		expect(keptChoice(JSON.stringify({ shown: false, look }))).toEqual({ shown: false, look });
		expect(keptChoice(null)).toEqual({ shown: true, look: DEFAULT_LOOK });
		expect(keptChoice('{not json')).toEqual({ shown: true, look: DEFAULT_LOOK });
		// A map the app has not, levels past the scale or too close, and a shown that is no yes or no: each the default.
		const keptWith = (over: Record<string, unknown>) =>
			keptChoice(JSON.stringify({ shown: false, look: { ...look, ...over } })).look;
		expect([
			keptWith({ map: 'jet' }),
			keptWith({ floorDb: -120 }),
			keptWith({ ceilingDb: 3 }),
			keptWith({ floorDb: -22 }),
			keptWith({ floorDb: -70.5 }),
		]).toEqual(Array(5).fill(DEFAULT_LOOK));
		expect(keptChoice(JSON.stringify({ shown: 'no', look })).shown).toBe(true);
	});
});
