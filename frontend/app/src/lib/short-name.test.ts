import { describe, expect, it } from 'vitest';
import { ProjectNaming, SHORT_NAME, shortNameOf } from './short-name.svelte.ts';

describe('the short name a title gives', () => {
	it.each([
		['Vasa portraits', 'vasa-portraits'],
		['Åsa Öbergs brev, 1712–14 (band 2)', 'asa-obergs-brev-1712-14-band-2'],
		['Kjøbenhavn & Færöarna', 'kjobenhavn-faeroarna'],
		['Łódź, Straße', 'lodz-strasse'],
		// Cut between two words, a last one that fits to its end kept, and inside a word only where it is the first.
		[`${'harbour '.repeat(5)}letters, 1712`, 'harbour-harbour-harbour-harbour-harbour-letters'],
		[
			'The protocols of the harbour masters of the harbour',
			'the-protocols-of-the-harbour-masters-of-the',
		],
		['a'.repeat(60), 'a'.repeat(48)],
	])('%s: a name a table may have', (title, name) => {
		expect(shortNameOf(title)).toBe(name);
		expect(name).toMatch(new RegExp(`^(?:${SHORT_NAME})$`));
	});

	it('is empty where a title holds no letter a table’s name may, so the person writes one', () => {
		expect(shortNameOf('書簡')).toBe('');
	});

	it('is the title’s until the person writes one, and again once they leave it empty', () => {
		const naming = new ProjectNaming();
		naming.title = 'Letters';
		naming.write('brev');
		naming.title = 'Letters 1712';
		expect(naming.short).toBe('brev');
		naming.write('');
		expect(naming.short).toBe('');
		naming.left();
		expect(naming.short).toBe('letters-1712');
	});
});
