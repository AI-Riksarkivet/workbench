import type { Locator, Page } from '@playwright/test';
import { expect } from './session';

/** The header's view picker. */
export const pickerOf = (page: Page): Locator => page.getByRole('button', { name: /^View: / });

/** Do `action` (its whole name, `Delete Harbour`) to the view applied, from the header's view picker. */
export async function viewAction(page: Page, action: string): Promise<void> {
	await pickerOf(page).click();
	await page.getByRole('menu').getByLabel(action, { exact: true }).click();
}

/** Save what is on screen as a new view named `name`, from the picker's form. */
export async function newView(page: Page, name: string): Promise<void> {
	await pickerOf(page).click();
	await page.getByRole('menuitem', { name: 'New view…' }).click();
	await page.getByLabel('View name').fill(name);
	await page.getByLabel('View name').press('Enter');
	await expect(pickerOf(page)).toHaveAccessibleName(`View: ${name}`);
}

/** Share the view applied, which is named `name`: its link. */
export async function sharedLink(page: Page, name: string): Promise<string> {
	await viewAction(page, `Share a link to ${name}`);
	const link = await page
		.getByRole('group', { name: `Shared: ${name}` })
		.getByRole('textbox', { name: `The link to ${name}` })
		.inputValue();
	await page.keyboard.press('Escape');
	return link;
}
