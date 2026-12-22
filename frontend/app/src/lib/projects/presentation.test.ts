import { describe, expect, it } from 'vitest';
import { roleSummary, roleWord } from './presentation.ts';

describe('the role a reader holds on a project, as the page says it', () => {
	it.each([
		[['can_administer', 'can_manage'], 'Owner', 'You own this project'],
		[['can_manage', 'can_review'], 'Manager', 'You manage this project'],
		[['can_review', 'can_annotate'], 'Reviewer', 'You review in this project'],
		[['can_annotate', 'can_claim'], 'Annotator', 'You annotate in this project'],
		[[], 'Viewer', 'You can view this project'],
	])('%j reads as the highest rung it holds', (permissions, word, said) => {
		expect(roleWord(permissions)).toBe(word);
		expect(roleSummary(permissions)).toMatch(new RegExp(`^${said}`));
	});
});
