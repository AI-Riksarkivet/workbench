import type { BrowserContext, Locator, Page, Request, Route } from '@playwright/test';
import { answerBytes, likeTable, rowsOf, tablesOf } from './arrow-answer';
import { expect, test, callsOf, person, signIn, watchCsp, type Call } from './session';
import { openItems, openScreen } from './rail';
import { EDGE } from './ports';
import { footer, shown } from './panel';
import { popOut } from './popout';
import type { MockIdentity } from './mock-oidc';
import { SENT_BACK_NOTE, type Elsewhere, type Fault, type WorkElsewhere } from './mock-projects';
import { FIRST_KEY } from './dpop';

// The project plane on the built app: the projects of the reader's organisations, one project's queue, review,
// settings, members and publish, and sending a search's rows to a project. A person's role on the seeded projects is
// the first word of their name (`e2e/mock-projects.ts`), and the mock annotator refuses as the service does.

async function as(context: BrowserContext, name: string): Promise<MockIdentity> {
	const who = person(name);
	await signIn(context, who);
	return who;
}

/** The annotator calls one person caused, by method and path (no query). */
async function annotatorCalls(page: Page, who: MockIdentity): Promise<Call[]> {
	return (await callsOf(page, who)).filter((call) => call.service === 'annotator');
}

const letters = (page: Page) => page.goto('/projects/letters?tab=items');
/** An item's name in the queue: its document's title and its page, the key only in its tooltip. */
const NAMES: Record<string, string> = {
	'letter-001/0': 'A letter from the harbour · page 1',
	'letter-001/1': 'A letter from the harbour · page 2',
	'letter-002/0': 'A letter about the harvest · page 1',
	'map-003/0': 'A map of the harbour · page 1',
};
/** One state's count in the data manager's state strip, which is also its filter by state. Its digits roll, so its
 *  count is read from its name ("In review 3"), never its text. */
const stateFilter = (page: Page, state: string) =>
	page.locator(`[data-slot="state-strip-item"][data-value="${state}"]`);
const row = (page: Page, key: string) =>
	page.getByRole('row').filter({ has: page.locator(`[title^="${key} ·"]`) });
/** Choose `option` of a select, whose list opens over the page. */
const choose = async (select: Locator, option: string): Promise<void> => {
	await select.click();
	await select.page().getByRole('option', { name: option, exact: true }).click();
};
/** What the last act did, as the toast in front says it. */
const outcome = (page: Page) => page.locator('[data-sonner-toast][data-front="true"]');
/** A row's step, from the menu its actions button opens: open, it is the one menu on the page. */
const step = async (of: Locator, name: string | RegExp): Promise<Locator> => {
	await of.getByTestId('row-actions').click();
	return of.page().getByRole('menuitem', { name });
};

test('the projects of the reader’s organisation are listed with their state and progress, every call proven', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	const violations = await watchCsp(page);

	await page.goto('/projects');

	await expect(page.getByRole('heading', { level: 1, name: 'Projects' })).toBeVisible();
	const list = page.getByRole('list', { name: 'Projects of acme' });
	await expect(
		list.getByRole('link', { name: /Letters.*Labeling.*1 of 4 items finished/s }),
	).toBeVisible();
	await expect(list.getByRole('link', { name: /Charters.*Labeling closed/s })).toBeVisible();
	await expect(page).toHaveTitle('Projects · workbench');
	// A project's address names it once, in its path.
	await expect(list.getByRole('link', { name: /Letters/ })).toHaveAttribute(
		'href',
		'/projects/letters',
	);
	const calls = await annotatorCalls(page, who);
	expect(calls).toContainEqual({
		service: 'annotator',
		method: 'GET',
		path: '/projects',
		status: 200,
	});
	expect((await callsOf(page, who)).filter((call) => call.refused !== undefined)).toEqual([]);
	expect(await violations()).toEqual([]);
});

test('the projects are found by a search or a stage, which the address holds, and open on those still worked on', async ({
	page,
	context,
}) => {
	await as(context, 'Viewer');
	await page.route(/\/api\/annotator\/projects\?tenant=acme/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { projects: { slug: string; state: string }[] };
		for (const p of body.projects) if (p.slug === 'letters') p.state = 'archived';
		await route.fulfill({ response: answer, json: body });
	});
	await page.goto('/projects');
	const links = page.getByRole('list', { name: 'Projects of acme' }).getByRole('link');
	await expect(links.first()).toContainText('Panel');
	await expect(links.filter({ hasText: 'Letters' })).toHaveCount(0);
	await expect(page.getByRole('radio', { name: /^Archived/ })).toHaveText(/Archived\s*1/);

	await page.getByRole('radio', { name: 'All' }).click();
	await expect(page).toHaveURL(/stage=all/);
	await expect(links.last()).toContainText('Letters');

	await page.getByRole('radio', { name: /^Archived/ }).click();
	await expect(links).toHaveCount(1);
	await expect(page).toHaveURL(/stage=archived/);
	await page.getByRole('radio', { name: 'All' }).click();
	await page.getByRole('searchbox', { name: 'Search the projects' }).fill('chart');
	await page.reload();

	await expect(links).toHaveText([/Charters/]);
	await page.getByRole('searchbox', { name: 'Search the projects' }).press('Escape');
	await expect(links.first()).toContainText('Panel');
});

test('a person in no organisation is told so, and nothing is listed for them', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Stranger');

	await page.goto('/projects');

	await expect(page.getByText('You belong to no organisation.')).toBeVisible();
	await expect(page.getByRole('button', { name: 'New project' })).toBeDisabled();
	// Said once: no stage is named empty beside it.
	await expect(page.getByRole('button', { name: 'Show every project' })).toHaveCount(0);
	// The one read besides `/me`: the projects they label in, in any organisation, of which they hold none.
	expect((await annotatorCalls(page, who)).map((call) => call.path)).toEqual(['/me', '/projects']);
});

test('a failed list says what failed and tries again', async ({ consoleGuard, page, context }) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/projects/,
		'the test fails the project list with a 503',
	);
	const who = await as(context, 'Viewer');
	await page.request.post(
		`${EDGE}/api/viewer/__fault?sub=${encodeURIComponent(who.sub)}&path=/projects&kind=fail`,
	);

	await page.goto('/projects');
	// Each read of the page says it failed: the organisation's list and the list of the projects the reader labels in.
	await expect(page.getByRole('alert')).toHaveText([
		'The projects of acme could not be read.',
		'The projects you label in could not be read.',
	]);
	await expect(
		page.getByText('Details: the annotator could not reach its state store'),
	).toHaveCount(2);
	await page.request.post(
		`${EDGE}/api/viewer/__fault?sub=${encodeURIComponent(who.sub)}&path=/projects&kind=clear`,
	);
	await page.getByRole('button', { name: 'Try again' }).first().click();

	await expect(page.getByRole('link', { name: /Letters/ })).toBeVisible();
});

test('a project is created from a template, its whole ontology in one document', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.goto('/projects');
	await page.getByRole('button', { name: 'New project' }).click();
	const posted = page.waitForRequest(
		(req) => req.method() === 'POST' && req.url().endsWith('/api/annotator/projects'),
	);
	// Its short name, which its published table is called by, is the title's until one is written; with neither, the
	// form points at the field, which says what it takes.
	const create = page.getByRole('button', { name: 'Create project' });
	const short = page.getByLabel('Short name');
	await create.click();
	await expect(short).toBeFocused();
	await expect(short).toHaveAccessibleDescription(/^Lowercase letters a to z and digits/);
	// A title stops at what the annotator takes, and one of spaces alone, which no page could show, is not sent.
	const title = page.getByLabel('Title');
	await title.fill('x'.repeat(300));
	await expect(title).toHaveValue('x'.repeat(200));
	await short.fill('portraits');
	await title.fill('   ');
	await create.click();
	await expect(title).toBeFocused();
	expect(await title.evaluate((field: HTMLInputElement) => field.validity.patternMismatch)).toBe(
		true,
	);
	await short.fill('');
	await title.fill('Portraits, 1712');

	await create.click();

	const body = (await posted).postDataJSON() as { tenant: string; slug: string; title: string };
	expect({ tenant: body.tenant, slug: body.slug, title: body.title }).toEqual({
		tenant: 'acme',
		slug: 'portraits-1712',
		title: 'Portraits, 1712',
	});
	await expect(page.getByRole('link', { name: /Portraits.*Draft/s })).toBeVisible();

	// The next project starts from a blank task: the YAML view's task is not carried into it.
	await page.getByRole('button', { name: 'New project' }).click();
	await page.getByRole('combobox', { name: 'Task template' }).click();
	// Every task offered is one the labeling screens serve.
	await expect(page.getByRole('option')).toHaveText([
		'Custom (type your own classes)',
		'Custom (define in YAML)',
		'OCR / HTR layout + transcription',
		'Object detection',
		'Segmentation',
		'Classification (whole item)',
		'NER / token classification',
		'DocQA / key information',
		'Reading order',
	]);
	await page.getByRole('option', { name: 'Custom (define in YAML)' }).click();
	await page.getByLabel('Short name').fill('scratch');
	await page.getByRole('button', { name: 'Create project' }).click();
	await expect(page.getByRole('link', { name: /scratch/ })).toBeVisible();
	await page.getByRole('button', { name: 'New project' }).click();
	await expect(page.getByRole('combobox', { name: 'Task template' })).toContainText(
		'Custom (type your own classes)',
	);
	await page.getByLabel('Short name').fill('seals');
	await page.getByRole('textbox', { name: /Label classes/ }).fill('seal');
	const next = page.waitForRequest(
		(req) => req.method() === 'POST' && req.url().endsWith('/api/annotator/projects'),
	);
	await page.getByRole('button', { name: 'Create project' }).click();
	const seals = (await next).postDataJSON() as { ontology: { classes: { name: string }[] } };
	expect(seals.ontology.classes.map((c) => c.name)).toEqual(['seal']);
});

test('the queue offers the canvas’s events, claim, submit and fix & accept, and opens each item to annotate or to view', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	// While the project is still being read, the tab says only where the reader is, never the project's id: a screen
	// reader announces the title on arrival.
	let release!: () => void;
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route('**/api/annotator/projects/letters', async (route) => {
		await held;
		return route.fallback();
	});
	await letters(page);
	await expect(page).toHaveTitle('Projects · workbench');
	release();
	// The tab names the project by its title, as its breadcrumb does.
	await expect(page).toHaveTitle('Letters · Projects · workbench');
	for (const [key, name] of [
		['letter-001/0', /^Claim/],
		['letter-001/1', /^Submit/],
		['letter-002/0', /^Fix & accept/],
	] as const) {
		await expect(await step(row(page, key), name)).toBeVisible();
		await page.keyboard.press('Escape');
	}
	// The item the reader holds opens to annotate, by a link; one nobody holds is claimed first.
	await expect(
		row(page, 'letter-001/1').getByRole('link', { name: `Annotate ${NAMES['letter-001/1']}` }),
	).toHaveAttribute('href', '/projects/letters/tasks/letters-t2');
	await expect(
		row(page, 'letter-001/0').getByRole('button', { name: `Annotate ${NAMES['letter-001/0']}` }),
	).toBeVisible();
	// An action on one item says what was done, naming it.
	await (await step(row(page, 'letter-001/1'), /^Submit/)).click();
	await expect(outcome(page)).toContainText(`Submitted for review: ${NAMES['letter-001/1']}.`);
});

test('the items table shows each item’s picture, and leaves out a column and a state no item has', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.goto('/projects/heap?tab=items');
	const table = page.getByRole('table');
	await expect(table.getByRole('row')).toHaveCount(26);
	const picture = table.getByRole('row').nth(1).locator('img');
	await expect
		.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth))
		.toBeGreaterThan(0);

	// Nobody has held, submitted or reviewed any of them; each was sent.
	await expect(table.getByRole('columnheader')).toHaveText(['', 'Item', 'Sent', 'Actions']);
	// One state leaves nothing to filter by and nothing to tell on a row: it is said in words.
	await expect(page.getByTestId('queue-filter')).toContainText('1,050 items, all unassigned');
	await expect(page.getByRole('group', { name: 'Filter by state' })).toHaveCount(0);
});

/** What `picture` shows, in the words the mock viewer draws on it: its document and the role its link was signed for. */
const drawnOn = (picture: Locator): Promise<string> =>
	picture.evaluate(async (img: HTMLImageElement) => {
		const svg = await (await fetch(img.src)).text();
		return new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement.textContent ?? '';
	});

test('a hit’s tile, an item’s tile and the quick view show the page’s thumbnail where the item’s own dataset declares one, and the page itself where it does not', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	// The letters' pages have thumbnails; the maps' have none.
	await page.route('**/api/datasets/lake~acme%24letters/descriptor*', async (route) => {
		const answer = await route.fetch();
		const described = await answer.json();
		described.declared.capabilities.frames = 'chunks.image';
		described.declared.frames = { thumbnail: 'page_thumb', thumbnail_mime: null };
		await route.fulfill({ response: answer, json: described });
	});

	for (const [dataset, project, role] of [
		['letters', 'letters', 'frame_thumbnail'],
		['maps', 'unscored', 'frame'],
	] as const) {
		await page.goto(`/datasets/lake~acme%24${dataset}?q=harbour`);
		const hit = page
			.getByRole('list', { name: 'Search results' })
			.getByRole('listitem')
			.filter({ has: page.locator('img').nth(1) })
			.first();
		// Its document's picture, and over it its page's.
		await expect.poll(() => drawnOn(hit.locator('img').nth(1))).toMatch(new RegExp(` ${role}$`));

		await page.goto(`/projects/${project}?tab=items`);
		const tile = page.getByRole('table').getByTestId('media-thumb-img').first();
		await expect.poll(() => drawnOn(tile)).toMatch(new RegExp(` ${role}$`));

		await page
			.getByRole('button', { name: /beside the table/ })
			.first()
			.press('Enter');
		const read = page.getByTestId('quick-view').getByTestId('media-thumb-img');
		await expect.poll(() => drawnOn(read)).toMatch(new RegExp(` ${role}$`));
	}
});

test('an annotator is offered no review of others’ work', async ({ page, context }) => {
	await as(context, 'Annotator');
	await letters(page);

	// The role is a word in the header, what it lets them do its tooltip and its description.
	await expect(page.getByTestId('reader-role')).toHaveText('Annotator');
	await expect(page.getByTestId('reader-role')).toHaveAccessibleDescription(
		'You annotate in this project: you claim items and label them.',
	);
	// Another's item in review offers the annotator nothing but to look at it.
	await step(row(page, 'letter-002/0'), /^Look/);
	await expect(page.getByRole('menuitem')).toHaveText(['Look beside the table']);
});

test('a reviewer requests changes with a note, and the note is read on the item’s row by whom, whole on demand', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await letters(page);

	const form = page.getByTestId('items-send-back');
	await (await step(row(page, 'letter-002/0'), /^Send back/)).click();
	await form.getByRole('textbox').fill('A first thought.');
	// A typed note is not lost by a click outside or by Cancel: the form asks; discarding empties it.
	await page.mouse.click(5, 5);
	await expect(form.getByTestId('send-back-discard')).toBeVisible();
	await form.getByRole('button', { name: 'Keep writing' }).click();
	await form.getByRole('button', { name: 'Cancel' }).click();
	await form.getByRole('button', { name: 'Discard' }).click();
	await expect(form).toHaveCount(0);
	await (await step(row(page, 'letter-002/0'), /^Send back/)).click();
	await expect(form.getByRole('textbox')).toHaveValue('');
	await form.getByRole('textbox').fill(SENT_BACK_NOTE);
	await form.getByRole('button', { name: 'Send back' }).click();

	await expect(row(page, 'letter-002/0')).toContainText('Changes requested');
	const note = row(page, 'letter-002/0').getByTestId('row-review-note');
	// By the reviewer's name, as they signed in.
	await expect(note.locator('summary')).toContainText('Reviewer: Check the class');
	await note.locator('summary').click();
	await expect(note.getByRole('listitem')).toContainText(SENT_BACK_NOTE);
	// Open, the note is said once: in the list, not again in the summary above it.
	await expect(note.getByText(SENT_BACK_NOTE).filter({ visible: true })).toHaveCount(1);
});

test('a viewer is offered no transition of the project, no publish, and not who holds it', async ({
	page,
	context,
}) => {
	await as(context, 'Viewer');
	await letters(page);

	await expect(page.getByTestId('reader-role')).toHaveAccessibleDescription(
		'You can view this project; your role does not let you change it.',
	);
	await expect(page.getByRole('button', { name: /Close labeling|Send items/ })).toHaveCount(0);
	await openScreen(page, 'Settings');
	await expect(page.getByTestId('members-not-shown')).toBeVisible();
	await openScreen(page, 'Publish');
	await expect(page.getByRole('button', { name: 'Publish…' })).toBeDisabled();
	await expect(page.getByText('Only a manager of the project publishes it.')).toBeVisible();
});

test('a manager freezes and publishes a project whose items are all finished @journey-publish', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Manager');
	// Where the deployment has nowhere to publish to, the screen says so and offers no publish.
	const nowhere = 'There is nowhere to publish to: this workbench is connected to no lakehouse.';
	const read = /\/api\/annotator\/projects\/charters$/;
	await page.route(read, async (route) => {
		const answer = await route.fetch();
		await route.fulfill({
			response: answer,
			json: { ...(await answer.json()), nowhere_to_publish: nowhere },
		});
	});
	await page.goto('/projects/charters?tab=items');
	await openScreen(page, 'Publish');
	const publish = page.getByRole('button', { name: 'Publish…' });
	await expect(publish).toBeDisabled();
	await expect(publish).toHaveAccessibleDescription(nowhere);

	await page.unroute(read);
	await page.reload();
	await publish.click();
	const sent = page.waitForRequest(
		(r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/projects/charters/events'),
	);

	await page
		.getByRole('dialog')
		.getByRole('button', { name: /Publish/ })
		.click();

	await expect(page.getByTestId('project-state')).toHaveText('Published');
	// No target named, none sent: the service publishes into its default namespace of the project's own warehouse.
	expect((await sent).postDataJSON()).toEqual({ event: 'publish' });
	expect(await annotatorCalls(page, who)).toContainEqual({
		service: 'annotator',
		method: 'POST',
		path: '/projects/charters/events',
		status: 200,
	});
});

test('a manager edits the labels while labeling, is told of labels the form cannot edit, and is offered no edit once the project is frozen', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	// A link from before may name another project than its own page's.
	await page.goto('/projects/pages?project=letters&tab=settings');
	await expect(page).toHaveURL(/\/projects\/pages\?tab=settings$/);
	await page.getByTestId('edit-ontology-trigger').click();
	const told = page.getByTestId('edit-ontology').getByTestId('ontology-too-rich');
	await expect(told).toContainText(
		'These labels have relations between labels, attributes, and shapes that differ from class to class, which this form cannot edit',
	);
	// What a class means can still be said, and a save of it keeps the rest of the definition.
	const editor = page.getByTestId('edit-ontology');
	await expect(editor.getByLabel('What figure means')).toBeFocused();
	await editor.getByLabel('What figure means').fill('A drawing or a print.');
	const example = editor.getByLabel('An example of figure');
	await example.fill('the first letter');
	const saved = page.waitForRequest((req) => req.method() === 'PATCH');
	await editor.getByRole('button', { name: 'Save' }).click();
	await expect(example).toHaveAccessibleDescription(
		'Paste the address of an item opened in its dataset.',
	);
	await expect(editor).toBeVisible();
	await example.fill(
		new URL('/datasets/lake~acme%24letters?row=letter-001&row=0&t=3', page.url()).href,
	);
	await editor.getByRole('button', { name: 'Save' }).click();
	await expect(editor).toHaveCount(0);
	const { ontology } = (await saved).postDataJSON() as {
		ontology: { classes: Record<string, unknown>[]; relations: unknown[] };
	};
	expect(ontology.relations).toHaveLength(1);
	expect(ontology.classes[0]).toMatchObject({
		name: 'figure',
		meaning: 'A drawing or a print.',
		example: { dataset: 'lake~acme$letters', key: 'letter-001/0' },
		attributes: [{ name: 'damaged' }, { name: 'place' }],
	});

	await letters(page);
	await openScreen(page, 'Settings');
	await expect(page.getByTestId('label-taxonomy')).toContainText('letter');
	await expect(page.getByTestId('edit-ontology-trigger')).toBeVisible();

	await page.getByRole('button', { name: 'Close labeling' }).click();

	await expect(page.getByTestId('project-state')).toHaveText('Labeling closed');
	await openScreen(page, 'Settings');
	await expect(page.getByTestId('edit-ontology-trigger')).toHaveCount(0);
});

test('a manager grants a role by name or by principal, and revoking the last owner is refused in the door’s words @journey-access', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/projects\/[^/]+\/members/,
		'the test revokes the last owner, which the annotator refuses',
	);
	await as(context, 'Owner');
	await letters(page);
	await openScreen(page, 'Settings');
	const members = page.getByTestId('members-panel');
	await members.getByRole('button', { name: 'Show who has access' }).click();
	await expect(members.getByTestId('member-row')).toHaveCount(1);

	// Offered by name: the people of the projects the owner manages whom the annotator knows (they signed in).
	await expect(members.getByLabel('Person to grant')).toBeVisible();
	await members.getByLabel('Person to grant').click();
	await page.getByRole('option', { name: 'Alma Alpha' }).click();
	await members.getByTestId('grant-member').click();
	await expect(members.getByTestId('member-row').filter({ hasText: 'Alma Alpha' })).toBeVisible();
	// Anyone else by their principal: someone who has not signed in here yet is that principal, said so.
	await members.getByLabel('Principal to grant').fill('kc~fay');
	await members.getByTestId('grant-member').click();
	const fay = members.getByTestId('member-row').filter({ hasText: 'kc~fay' });
	await expect(fay).toContainText('has not signed in here yet');
	await expect(fay.getByRole('button', { name: /^Revoke — annotator from fay/ })).toBeVisible();
	// A revoke is held, or pressed twice.
	const revokeOwner = members.getByRole('button', { name: /^Revoke — owner from Owner/ });
	await revokeOwner.click();
	await members.getByRole('button', { name: 'Press again — revoke owner from Owner' }).click();

	await expect(members).toContainText(
		'Owner holds the only remaining owner on this project — grant another owner or manager first',
	);
	await expect(members.getByTestId('member-row')).toHaveCount(3);
});

test('removing an item waits for a yes, and removing many or revoking a role for a held or a second press, never a single click', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Owner');
	await letters(page);
	const deletes = async (fragment: string) =>
		(await annotatorCalls(page, who)).filter(
			(c) => c.method === 'DELETE' && c.path.includes(fragment),
		);

	// A row's remove is the last of its menu and asks by name before anything is sent.
	await (await step(row(page, 'letter-001/0'), /^Remove/)).click();
	const ask = page.getByRole('alertdialog', { name: `Remove ${NAMES['letter-001/0']}?` });
	await ask.getByRole('button', { name: 'Cancel' }).click();
	await expect(ask).toHaveCount(0);
	expect(await deletes('/tasks/')).toEqual([]);
	await (await step(row(page, 'letter-001/0'), /^Remove/)).click();
	await ask.getByRole('button', { name: 'Remove' }).click();
	await expect(outcome(page)).toContainText(`Removed: ${NAMES['letter-001/0']}.`);
	await expect(row(page, 'letter-001/0')).toHaveCount(0);
	expect(await deletes('/tasks/')).toHaveLength(1);

	// The bulk remove: one click arms it, nothing is sent; the second press removes what is selected.
	await row(page, 'letter-001/1').getByRole('checkbox').check();
	const bulk = page.getByTestId('bulk-remove');
	await bulk.click();
	await expect(bulk).toHaveAccessibleName(
		'Press again — remove the selected item from the project',
	);
	expect(await deletes('/tasks/')).toHaveLength(1);
	await bulk.click();
	await expect(row(page, 'letter-001/1')).toHaveCount(0);
	expect(await deletes('/tasks/')).toHaveLength(2);

	// A role revoked by two presses, granted again, is revoked again the same way: its control starts afresh.
	await openScreen(page, 'Settings');
	const members = page.getByTestId('members-panel');
	await members.getByRole('button', { name: 'Show who has access' }).click();
	const fay = members.getByTestId('member-row').filter({ hasText: 'kc~fay' });
	for (const time of [1, 2]) {
		await members.getByLabel('Principal to grant').fill('kc~fay');
		await members.getByTestId('grant-member').click();
		const revoke = fay.getByTestId('revoke-member');
		await expect(revoke).toHaveAccessibleName(/^Revoke — annotator from fay/);
		await revoke.click();
		await expect(revoke).toHaveAccessibleName('Press again — revoke annotator from fay');
		expect(await deletes('/members')).toHaveLength(time - 1);
		await expect(fay).toBeVisible();
		await revoke.click();
		await expect(fay).toHaveCount(0);
		expect(await deletes('/members')).toHaveLength(time);
	}
});

test('with authorization off, the header, Access and the assign dialog say everyone holds every role and offer no grant', async ({
	page,
	context,
}) => {
	// The annotator's answer with authorization off (`members.list_members`): nobody listed, and the flag saying why.
	await page.route(/\/api\/annotator\/projects\/letters\/members$/, (route) =>
		route.fulfill({
			json: { members: [], grantable: [], people: {}, authorization_off: true },
		}),
	);
	await as(context, 'Owner');
	await page.goto('/projects/letters?tab=items&state=unassigned');
	await expect(page.getByTestId('reader-role')).toHaveAccessibleDescription(
		'Authorization is off in this deployment: everyone holds every role on this project, and no role is granted.',
	);
	await page.getByRole('checkbox', { name: 'Select all rows' }).check();
	await page.getByTestId('bulk-assign').click();
	await expect(page.getByTestId('assign-authorization-off')).toContainText(
		'everyone holds every role',
	);
	await expect(page.getByRole('textbox', { name: 'Their principal' })).toHaveAttribute(
		'placeholder',
		'Their principal (idp~subject)',
	);
	await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();

	await openScreen(page, 'Settings');
	const members = page.getByTestId('members-panel');
	await members.getByRole('button', { name: 'Show who has access' }).click();

	await expect(members.getByTestId('members-authorization-off')).toContainText(
		'Authorization is off in this deployment, so everyone holds every role on this project',
	);
	await expect(members.getByTestId('member-row')).toHaveCount(0);
	await expect(members.getByTestId('grant-member')).toHaveCount(0);
	await expect(members.getByTestId('members-error')).toHaveCount(0);
});

test('a project the reader cannot see reads the same whether it exists or not @journey-access', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		404,
		/\/api\/annotator\/projects\//,
		'the test opens a project the reader cannot see',
	);
	await as(context, 'Stranger');

	await page.goto('/projects/letters?tab=items');

	await expect(
		page.getByRole('heading', { level: 1, name: 'No project letters that you can see' }),
	).toBeVisible();
	await expect(page.getByRole('link', { name: 'Back to the projects' })).toBeVisible();
	// Nothing read, no live feed: the page says nothing of where it stands, so it has no status bar.
	await expect(page.getByRole('region', { name: 'Status' })).toHaveCount(0);
	const seen = (await page.getByRole('main').innerText()).replaceAll('letters', 'nowhere');

	await page.goto('/projects/nowhere');
	await expect(
		page.getByRole('heading', { level: 1, name: 'No project nowhere that you can see' }),
	).toBeVisible();
	expect(await page.getByRole('main').innerText()).toBe(seen);
});

/** The next save of an item's work: the rows it adds. */
const nextInserts = async (page: Page): Promise<Record<string, unknown>[]> => {
	const save = await page.waitForRequest(
		(req) =>
			req.method() === 'POST' &&
			new URL(req.url()).pathname.startsWith('/api/annotator/api/annotations/'),
	);
	return (save.postDataJSON() as { inserts: Record<string, unknown>[] }).inserts;
};

test('a link followed in a dialog of a popped-out panel opens in the page, whose dock and its windows go', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/datasets/lake~acme%24maps?project=letters&q=harbour');
	await expect(footer(page, 'Results')).toContainText('3');
	const popout = await popOut(page, 'Results');
	await footer(popout, 'Results')
		.getByRole('button', { name: 'Send 3 items to a project' })
		.click();
	const dialog = popout.getByTestId('send-to-project');
	await dialog.getByRole('button', { name: 'Send 3 items', exact: true }).click();
	const closed = popout.waitForEvent('close');
	await dialog.getByRole('link', { name: 'Open the project' }).click();
	await expect(page).toHaveURL(/\/projects\/letters$/);
	await expect(page.getByRole('heading', { name: 'Letters' })).toBeVisible();
	await closed;
});

test('the rows a search answered are sent to a project, labelled, appear in its queue, and offer that label where they are labelled: by its key in the grid, and on the canvas’s side panel @journey-send', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await page.goto('/datasets/lake~acme%24maps?project=letters');
	await page.getByRole('searchbox').fill('harbour');
	await page.keyboard.press('Enter');
	// The Results panel's footer sends what the search listed, and counts it.
	const send = footer(page, 'Results').getByRole('button', { name: 'Send 3 items to a project' });
	await send.click();
	const dialog = page.getByTestId('send-to-project');
	await expect(dialog.getByTestId('send-project')).toHaveAccessibleName('Project Letters (acme)');
	await choose(dialog.getByLabel('Label every item as'), 'letter');
	const posted = page.waitForRequest((req) =>
		req.url().endsWith('/api/annotator/projects/letters/items'),
	);

	await dialog.getByRole('button', { name: 'Send 3 items', exact: true }).click();

	const items = (
		(await posted).postDataJSON() as {
			items: { source: { where: string; keys: string[] }; prediction: unknown }[];
		}
	).items;
	expect(items).toHaveLength(3);
	expect(items[0]).toMatchObject({
		source: { where: 'lake~acme$maps', table: 'chunks', dataset_version: 2 },
		prediction: [{ shape_type: 'tag', label: 'letter' }],
	});
	await expect(dialog.getByTestId('send-done')).toContainText('Sent 3 items.');
	// A row is one item of a project: sent again, none is added.
	await page.keyboard.press('Escape');
	await send.click();
	await dialog.getByRole('button', { name: 'Send 3 items', exact: true }).click();
	await expect(dialog.getByTestId('send-done')).toContainText(
		'Sent 3 items: 0 new, 3 already in the project.',
	);
	await dialog.getByRole('link', { name: 'Open the project' }).click();
	await openItems(page, 'All');
	await expect(row(page, items[0]!.source.keys[0]!).filter({ hasText: 'maps' })).toHaveCount(1);

	// In the grid each new item says the label it was sent with, which is no label of it yet; the label's key gives it.
	await openItems(page, 'To label');
	const suggested = grid(page)
		.getByRole('gridcell')
		.filter({ has: page.getByTestId('grid-cell-suggested') });
	await expect(suggested.getByTestId('grid-cell-labels')).toHaveText(
		Array.from({ length: 3 }, () => /^\s*no label\s*letter\?\s*$/),
	);
	const [byKey = '', onCanvas = ''] = await suggested.evaluateAll((cells) =>
		cells.map((cell) => cell.getAttribute('data-task') ?? ''),
	);
	await expect(cellOf(page, byKey)).toHaveAttribute('aria-label', /no label; suggested letter/);
	await cellOf(page, byKey).focus();
	const inGrid = nextInserts(page);
	await page.keyboard.press('1');
	// Taken by a person, it is a label like any other that says where it came from.
	const taken = { shape_type: 'tag', label: 'letter', status: 'accepted', source: 'bulk' };
	expect(await inGrid).toEqual([expect.objectContaining(taken)]);
	await expect(labelsOf(page, byKey)).toHaveText('letter');

	// On the canvas its side panel offers it to the person who labels the item, from when the item's own labels are read
	// until it is one of them.
	let release = (): void => {};
	const held = new Promise<void>((done) => (release = done));
	await page.route(/\/api\/annotator\/api\/annotations\//, async (route) => {
		await held;
		await route.continue();
	});
	await page.goto(`/projects/letters/tasks/${onCanvas}`);
	await page.getByTestId('task-claim').click();
	await expect(page.getByTestId('task-panel-title')).toHaveText('Labeling');
	const offer = page.getByRole('group', { name: 'Suggested when the item was sent' });
	await expect(offer).toHaveCount(0);
	// Nor is a class pressed before then: the item may have it already, and would hold it twice.
	await expect(page.getByTestId('classify-letter')).toBeDisabled();
	release();
	await expect(offer.getByRole('button')).toHaveText(['Take letter']);
	await offer.getByRole('button', { name: 'Take letter' }).click();
	await expect(page.getByTestId('classify-letter')).toHaveAttribute('aria-pressed', 'true');
	await expect(offer).toHaveCount(0);
	const fromPanel = nextInserts(page);
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	expect(await fromPanel).toEqual([expect.objectContaining(taken)]);
	expect((await callsOf(page, who)).filter((call) => call.refused !== undefined)).toEqual([]);
});

test('a corpus of texts is browsed by its rows a page at a time, in the table too, and a page of them is sent as text', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	// The page is on another search of the corpus, over a table of its own: what is sent names that one, at its version.
	await page.route(/\/api\/datasets\/lake~acme%24memos\/descriptor(\?|$)/, async (route) => {
		const response = await route.fetch();
		const memos = await response.json();
		const { search } = memos.declared;
		memos.tables.drafts = { ...memos.tables.memos, name: 'drafts', version: 5 };
		memos.declared.searches = [
			{ ...search, name: 'default' },
			{ ...search, name: 'drafts', row_table: 'drafts' },
		];
		await route.fulfill({ response, json: memos });
	});
	await page.goto('/datasets/lake~acme%24memos?project=letters&table=drafts');

	await expect(shown(page, 'Results')).toHaveText('1–24 of 30 rows');
	const results = page.getByRole('list', { name: 'Search results' });
	await expect(results.getByRole('listitem')).toHaveCount(24);
	await footer(page, 'Results')
		.getByRole('navigation', { name: 'Row pages' })
		.getByLabel('Next page')
		.click();
	await expect(results.getByRole('listitem')).toHaveCount(6);
	await expect(shown(page, 'Results')).toHaveText('25–30 of 30 rows');
	await page.getByRole('button', { name: 'Table', exact: true }).click();
	await expect(
		page.getByRole('cell', { name: /Line 10: the harbour master/ }).first(),
	).toBeVisible();
	await footer(page, 'Results').getByRole('button', { name: 'Send 6 items to a project' }).click();
	const dialog = page.getByTestId('send-to-project');
	await expect(dialog).toContainText('From the rows listed in Memos (Lake).');
	const posted = page.waitForRequest((req) =>
		req.url().endsWith('/api/annotator/projects/letters/items'),
	);

	await dialog.getByRole('button', { name: 'Send 6 items', exact: true }).click();

	const items = (
		(await posted).postDataJSON() as {
			items: {
				source: { where: string; table: string; keys: string[]; dataset_version: number };
				media: { kind: string };
			}[];
		}
	).items;
	for (const { source } of items)
		expect([source.table, source.dataset_version]).toEqual(['drafts', 5]);
	expect(items.map((item) => [item.source.where, item.source.keys[0], item.media.kind])).toEqual(
		[4, 5, 6, 7, 8, 9].map((line) => ['lake~acme$memos', `memo2/${line}`, 'text']),
	);
	expect((await callsOf(page, who)).filter((call) => call.refused !== undefined)).toEqual([]);
	// Six items, each its own row's key, each called by its memo and its place in it, never alike.
	await dialog.getByRole('link', { name: 'Open the project' }).click();
	await openItems(page, 'All');
	for (const line of [4, 9]) {
		await expect(row(page, `memo2/${line}`)).toContainText('Memo 3');
		await expect(row(page, `memo2/${line}`).getByTestId('item-place')).toHaveText(
			`part ${line + 1}`,
		);
	}
});

const panel = (page: Page) => page.goto('/projects/panel?tab=items');

test('a person’s accept rate is of their submissions a review decided, and none while none is decided', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await panel(page);
	// alpha: one accepted, one in review; beta: one accepted; the reader: one in review; and one who holds an item.
	await page.getByRole('button', { name: /^People/ }).click();
	const rates = page.getByTestId('annotator-metrics').getByTestId('accept-rate');
	await expect(rates).toHaveCount(4);
	expect((await rates.allTextContents()).map((t) => t.trim()).sort()).toEqual([
		'100%',
		'100%',
		'—',
		'—',
	]);
	await expect(
		page.getByTestId('annotator-metrics').getByRole('columnheader', { name: 'Accept rate' }),
	).toHaveAttribute(
		'title',
		'Of the items they submitted that are accepted or were sent back, the share accepted',
	);
});

test('consensus: each replica wears its chip, and the create form sends how many annotators each item gets', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await panel(page);
	await expect(page.getByText('Copy 1 of 2')).toHaveCount(2);
	await expect(page.getByText('Copy 2 of 2')).toHaveCount(2);

	await page.goto('/projects');
	await page.getByRole('button', { name: 'New project' }).click();
	await page.getByLabel('Short name').fill('panel-two');
	await page.getByLabel(/annotators per item/i).fill('3');
	const posted = page.waitForRequest(
		(req) => req.method() === 'POST' && req.url().endsWith('/api/annotator/projects'),
	);
	await page.getByRole('button', { name: 'Create project' }).click();

	expect(((await posted).postDataJSON() as { consensus_n: number }).consensus_n).toBe(3);
});

test('adjudication: a manager picks the canonical replica, the pick is PUT, and the queue marks it', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Manager');
	await panel(page);
	await openScreen(page, 'Publish');
	const adjudication = page.getByTestId('adjudication-panel');
	// Whose work each replica is, by the name they wrote under.
	await expect(adjudication.getByTestId('person')).toHaveText([
		'Alma Alpha',
		'Bert Beta',
		'Alma Alpha',
		'Manager',
	]);

	await adjudication.getByRole('button', { name: 'Pick' }).first().click();

	// The chip, not the panel's instruction, which also says the word.
	await expect(adjudication.getByText('Picked', { exact: true })).toHaveAttribute(
		'title',
		'picked by Manager',
	);
	await expect(adjudication.getByRole('button', { name: 'Pick', exact: true })).toHaveCount(0);
	await expect(adjudication.getByRole('button', { name: 'Re-pick' })).toHaveCount(1);
	await openScreen(page, 'Items');
	await openItems(page, 'All');
	const replica = (key: string, by: string) => row(page, key).filter({ hasText: by });
	await expect(replica('letter-001/0', 'Alma Alpha').getByText('Picked')).toBeVisible();
	await expect(replica('letter-001/0', 'Bert Beta').getByText('Picked')).toHaveCount(0);
	expect(await annotatorCalls(page, who)).toContainEqual({
		service: 'annotator',
		method: 'PUT',
		path: '/projects/panel/adjudications/panel-g1',
		status: 200,
	});
});

test('assign names a recipient, and the item is theirs', async ({ page, context }) => {
	await as(context, 'Manager');
	await letters(page);

	await (await step(row(page, 'letter-001/0'), 'Assign…')).click();
	await page.getByRole('dialog').getByRole('textbox', { name: 'Their principal' }).fill('kc~fay');
	await page.getByRole('dialog').getByRole('button', { name: 'Assign', exact: true }).click();

	await expect(row(page, 'letter-001/0')).toContainText('Claimed');
	// Assigned from its own row, the item is named.
	await expect(outcome(page)).toContainText(`Assigned to fay: ${NAMES['letter-001/0']}.`);
	// fay has written nothing, so no name is kept for her: her principal's subject, the principal its tooltip.
	await expect(row(page, 'letter-001/0').getByTitle(/kc~fay/)).toHaveText(/^fay\s*pinned$/);
});

test('a bulk accept fires one gated event per item, and a partial failure names what failed and what landed', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/tasks\/[^/]+\/events/,
		'the test fails one item’s event with a 503',
	);
	const who = await as(context, 'Manager');
	await page.request.post(
		`${EDGE}/api/viewer/__fault?sub=${encodeURIComponent(who.sub)}&path=/tasks/judging-b/events&kind=fail`,
	);
	await page.goto('/projects/judging?tab=items&state=in_review');
	await page.getByRole('checkbox', { name: 'Select all rows' }).check();

	await page.getByTestId('bulk-accept').click();

	await expect(
		page.getByText(
			/^2 of 3 — A letter about the harvest · page 1: the annotator could not reach its state store$/,
		),
	).toBeVisible();
	await expect(stateFilter(page, 'accepted')).toHaveAccessibleName('Accepted 3');
	await expect(stateFilter(page, 'in_review')).toHaveAccessibleName('In review 1');
});

test('an item the reader submitted is offered no verdict in the table, the quick view or a bulk accept', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.setViewportSize({ width: 1440, height: 900 });
	await panel(page);
	const replicas = row(page, 'letter-002/0');
	const own = replicas.filter({ hasNotText: 'Alma Alpha' });
	const verdict = { name: /^(Accept|Fix & accept|Send back…)$/ };
	await step(replicas.filter({ hasText: 'Alma Alpha' }), verdict.name);
	await expect(page.getByRole('menuitem', verdict)).toHaveCount(3);
	await page.keyboard.press('Escape');
	// The reader's own submission offers no verdict.
	await step(own, /^Look/);
	await expect(page.getByRole('menuitem', verdict)).toHaveCount(0);
	await page.keyboard.press('Escape');
	// A press on the row opens the item beside the table, as its own button does from the keyboard.
	await own.getByRole('button', { name: /beside the table/ }).focus();
	await page.keyboard.press('Enter');
	const quick = page.getByTestId('quick-view');
	// The pane names the item as the table does, and its actions stay in view at a laptop's height.
	await expect(quick.getByTestId('quick-name')).toHaveText('A letter about the harvest · page 1');
	await expect(quick.getByTestId('quick-accept')).toHaveCount(0);
	await expect(quick.getByTestId('quick-next')).toBeInViewport();
	await replicas.nth(0).getByRole('checkbox').check();
	await replicas.nth(1).getByRole('checkbox').check();

	await page.getByTestId('bulk-accept').click();

	await expect(outcome(page)).toContainText('Accepted: 1 item.');
	await expect(replicas.filter({ hasText: 'Alma Alpha' })).toContainText('Accepted');
	await expect(own).toContainText('In review');
});

test('annotations made elsewhere are imported into the item the reader holds', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await letters(page);

	const chosen = page.waitForEvent('filechooser');
	await (await step(row(page, 'letter-001/1'), /^Import annotations/)).click();
	await (
		await chosen
	).setFiles({
		name: 'shapes.arrow',
		mimeType: 'application/vnd.apache.arrow.stream',
		buffer: Buffer.from('ARROW'),
	});

	await expect(outcome(page)).toContainText(`Imported 1 annotation: ${NAMES['letter-001/1']}.`);
	expect(await annotatorCalls(page, who)).toContainEqual({
		service: 'annotator',
		method: 'POST',
		path: '/tasks/letters-t2/import',
		status: 200,
	});
});

test('a failed publish says what stands, and a retry publishes and reads its lineage back @journey-publish', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Manager');
	await page.goto('/projects/minutes?tab=items');
	await openScreen(page, 'Publish');
	await expect(
		page.getByText('The lakehouse did not answer. Publish again to go on from where it stopped.'),
	).toBeVisible();
	await expect(page.getByText('at: writing batch 3 of 4')).toBeVisible();
	await expect(page.getByTestId('publish-written')).toHaveText(
		'2 of 4 batches written to annotations$acme$minutes_0a1b2c3d4e5f (version 2). A retry never writes those again.',
	);

	await page.getByRole('button', { name: 'Retry publish' }).click();

	await expect(page.getByTestId('project-state')).toHaveText('Published');
	await expect(page.getByTestId('publish-lineage')).toContainText(
		"The lakehouse records this publish's run on every version it wrote, read from lake~acme$letters$chunks.",
	);
	const published = page.getByText(/^40 rows · version 4 · by/);
	await expect(published).toHaveText('40 rows · version 4 · by Manager');
	await expect(published.getByTitle(who.sub)).toHaveText('Manager');
});

test('a publish that cannot be resumed is abandoned, its partial table named on the project', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.goto('/projects/ledgers?tab=items');
	await openScreen(page, 'Publish');
	await expect(
		page.getByText(/^The project's items are not as they were when this publish read them\./),
	).toBeVisible();
	// The abandon is offered once, on the Publish screen beside what it does, never as a bare button in the header.
	await expect(page.getByRole('button', { name: 'Abandon this publish' })).toHaveCount(1);
	await expect(page.getByRole('button', { name: 'Abandon publish', exact: true })).toHaveCount(0);

	await page.getByRole('button', { name: 'Abandon this publish' }).click();

	await expect(page.getByTestId('publish-abandoned')).toContainText(
		'annotations$acme$ledgers_9f8e7d6c5b4a — 1 of 2 batches, version 1, never whole.',
	);
	await expect(page.getByRole('button', { name: 'Publish…' })).toBeVisible();
});

test('a manager picks a granted location for an export target, and an export says how far it is and what it wrote where, or why it failed; with an item unsettled, or no store, the panel says why and offers no export @journey-export', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Manager');
	await page.goto('/projects/minutes?tab=items');
	await openScreen(page, 'Publish');
	const exports = page.getByTestId('exports-panel');

	await exports.getByLabel('Target kind').click();
	await page.getByRole('option', { name: 'Hugging Face dataset' }).click();
	await exports.getByLabel('Granted location').click();
	await expect(page.getByRole('option')).toHaveText([
		's3://workbench-exports',
		's3://shared-datasets/labels',
	]);
	await page.getByRole('option', { name: 's3://workbench-exports' }).click();
	await exports.getByTestId('export-target-prefix').fill('/minutes/');
	await exports.getByTestId('add-export-target').click();
	await expect(exports.getByTestId('export-target')).toContainText(
		/Hugging Face dataset\s+s3:\/\/workbench-exports\/minutes\s/,
	);
	// The export's record as the annotator keeps it while its run writes, which the open page reads by itself.
	let stands: Record<string, unknown> = {};
	await page.route(/\/api\/annotator\/projects\/minutes$/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		body.recent_exports = body.recent_exports.map((made: object) => ({ ...made, ...stands }));
		await route.fulfill({ response: answer, json: body });
	});
	const made = exports.getByTestId('export-record');
	const start = exports.getByTestId('export-to-target');
	const resume = made.getByRole('button', { name: 'Resume' });
	const started: string[] = [];
	page.on('request', (sent) => {
		if (/\/export-targets\/[^/]+\/exports$/.test(sent.url())) started.push(sent.url());
	});
	// Two presses make one export, and the keyboard goes on from its record.
	await start.press('Enter');
	await expect(made).toBeFocused();
	await expect(made).toContainText(
		/^Exporting\s+s3:\/\/workbench-exports\/minutes\/minutes_1e6f7a8b9c0d\s+by Manager, .+\s+Reading the items: 0 of 1,200\s*$/,
	);
	const taken =
		'An export to this place is being written now. Wait until it ends, then export again.';
	await expect(start).toHaveAttribute('aria-disabled', 'true');
	await expect(start).toHaveAccessibleDescription(taken);
	await start.focus();
	await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(taken);
	await start.press('Enter');
	await start.dblclick({ force: true });
	expect(started).toHaveLength(1);
	// Another act in the panel leaves it refused.
	await exports.getByTestId('export-target-prefix').fill('elsewhere');
	await exports.getByTestId('add-export-target').click();
	await expect(exports.getByTestId('export-target')).toHaveCount(2);
	await expect(start.first()).toHaveAttribute('aria-disabled', 'true');
	await exports.getByRole('button', { name: /^Remove target .*elsewhere$/ }).click();
	await expect(exports.getByTestId('export-target')).toHaveCount(1);
	await expect(start).toHaveAttribute('aria-disabled', 'true');
	await expect(made.getByTitle(who.sub)).toHaveText('Manager');
	stands = { items_read: 700 };
	await expect(made.getByTestId('export-progress')).toHaveText('Reading the items: 700 of 1,200');
	const { height } = (await made.boundingBox())!;
	stands = { batches: 3, batches_written: 2 };
	await expect(made.getByTestId('export-progress')).toHaveText('2 of 3 batches written');
	await expect(resume).toHaveCount(0);

	stands = {
		...stands,
		state: 'failed',
		error: 'The object store did not answer. Resume goes on from where it stopped.',
	};
	await expect(made).toContainText(/^Export failed\s/);
	await expect(made).toContainText('The object store did not answer.');
	expect((await made.boundingBox())!.height, 'the record keeps its height').toBe(height);
	await expect(start).not.toHaveAttribute('aria-disabled', 'true');
	await resume.focus();
	stands = {};
	const sent = page.waitForResponse(/\/exports\/[^/]+\/resume$/);
	await resume.press('Enter');
	expect((await sent).status()).toBe(202);
	await expect(made).toContainText(/^Exporting\s/);
	await expect(made).toBeFocused();
	await expect(made).toContainText('resumed by Manager');

	const reopened =
		'An item was reopened, so this export cannot go on. Export again once every item is accepted or skipped.';
	stands = { state: 'failed', error: reopened, resumable: false };
	await expect(made).toContainText(reopened);
	expect((await made.boundingBox())!.height, 'the record keeps its height').toBe(height);
	await expect(resume).toHaveCount(0);

	stands = {};
	await page.reload();
	await openScreen(page, 'Publish');
	await expect(made).toContainText(/^Exporting\s/);
	stands = { state: 'written', rows: 1, batches: 1, batches_written: 1 };
	await expect(made).toContainText(/^Exported\s+s3:/);
	await expect(made.getByTestId('export-progress')).toHaveText('1 row');
	await expect(exports.getByRole('status')).toHaveText('Exported');
	await page.unrouteAll({ behavior: 'wait' });

	await page.route(/\/api\/annotator\/projects\/minutes\/tasks\?/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		body.may_publish = false;
		body.terminal = body.total - 1;
		await route.fulfill({ response: answer, json: body });
	});
	await page.reload();
	await openScreen(page, 'Publish');
	await expect(exports.getByTestId('export-refused')).toHaveText(
		'Every item must be accepted or skipped before the project is exported.',
	);
	await expect(start).toHaveAttribute('aria-disabled', 'true');

	await page.route(/\/api\/annotator\/projects\/minutes$/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		body.exports = { store: false, grants: [] };
		await route.fulfill({ response: answer, json: body });
	});
	await page.reload();
	await openScreen(page, 'Publish');
	await expect(exports.getByTestId('export-unavailable')).toHaveText(
		'Exports are not set up here: the workbench was given nowhere to write files.',
	);
	await expect(exports.getByTestId('add-export-target')).toHaveCount(0);
	await expect(exports.getByTestId('export-refused')).toHaveCount(0);
});

test('an export another manager starts shows on an open Publish screen by itself, and a viewer is told who may export and resume', async ({
	page,
	context,
	browser,
}) => {
	const host = await as(context, 'Manager');
	const theirs = await browser.newContext();
	const viewer = await as(theirs, 'Viewer');
	await join(page, viewer, host);
	const watching = await theirs.newPage();
	await page.goto('/projects/minutes?tab=publish');
	const exports = page.getByTestId('exports-panel');
	await exports.getByTestId('add-export-target').click();
	await expect(exports.getByTestId('export-target')).toBeVisible();

	// The screen polls only while something is being written: nothing is, so only the live change can bring the record.
	let failed = false;
	await watching.route(/\/api\/annotator\/projects\/minutes$/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		if (failed)
			body.recent_exports = body.recent_exports.map((made: object) => ({
				...made,
				state: 'failed',
				error: 'The object store did not answer. Resume goes on from where it stopped.',
			}));
		await route.fulfill({ response: answer, json: body });
	});
	await watching.goto('/projects/minutes?tab=publish');
	const shown = watching.getByTestId('exports-panel');
	const start = shown.getByTestId('export-to-target');
	await expect(start).toHaveAccessibleDescription('Only a manager of the project exports it.');
	await expect(shown.getByTestId('export-refused')).toHaveText(
		'Only a manager of the project exports it.',
	);
	await expect(shown.getByTestId('export-record')).toHaveCount(0);

	await exports.getByTestId('export-to-target').click();

	await expect(shown.getByTestId('export-record')).toContainText('Reading the items');
	failed = true;
	await expect(shown.getByRole('button', { name: 'Resume' })).toHaveAccessibleDescription(
		'Only a manager of the project exports it.',
	);
	await theirs.close();
});

test('a closed project with no items says so where it would be published and exported', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.route(/\/api\/annotator\/projects\/charters\/tasks\?/, async (route) => {
		const answer = await route.fetch();
		const body = await answer.json();
		await route.fulfill({
			response: answer,
			json: { ...body, counts: {}, total: 0, terminal: 0, may_publish: false, details: [] },
		});
	});
	await page.goto('/projects/charters?tab=publish');
	await expect(page.getByTestId('export-refused')).toHaveText(
		'The project has no items to export.',
	);
	await expect(page.getByText('The project has no items to publish.')).toBeVisible();
	await expect(page.getByText(/Every item must be/)).toHaveCount(0);
});

test('a lease that has lapsed reads as expired, never as held', async ({ page, context }) => {
	await as(context, 'Manager');
	await panel(page);

	await expect(row(page, 'map-003/0')).toContainText(/expired/i);
});

test('task YAML that does not parse names each error once and blocks the create', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.goto('/projects');
	await page.getByRole('button', { name: 'New project' }).click();
	await page.getByLabel('Short name').fill('broken');
	await page.getByRole('combobox', { name: 'Task template' }).click();
	await page.getByRole('option', { name: 'Custom (define in YAML)' }).click();

	await page
		.getByRole('textbox', { name: /YAML/i })
		.fill('labels:\n  - name: a\n    draw: [nope, nope]\n');

	const errors = page.getByTestId('task-faults').getByRole('listitem');
	await expect(errors).toHaveText([
		'labels[0].draw: `nope` is not one of bbox, polygon, mask, segment',
	]);
	await expect(page.getByRole('button', { name: 'Create project' })).toBeDisabled();
});

test('a viewer is offered no project to send to: the list is the projects the store lets them send items to', async ({
	page,
	context,
}) => {
	await as(context, 'Viewer');
	await page.goto('/datasets/lake~acme%24letters?project=letters');
	await page.getByRole('searchbox').fill('harbour');
	await page.keyboard.press('Enter');
	await footer(page, 'Results').getByRole('button', { name: 'Send 3 items to a project' }).click();
	const dialog = page.getByTestId('send-to-project');

	// With no project to send to, a new one is what the dialog opens on.
	await expect(dialog.getByRole('radio', { name: 'New project' })).toBeChecked();
	await dialog.getByRole('radio', { name: 'Existing project' }).click();
	await expect(dialog.getByText('No project is taking items.')).toBeVisible();
	await expect(dialog.getByTestId('send-project')).toBeDisabled();
	await expect(dialog.getByRole('button', { name: /^Send / })).toBeDisabled();
});

test('items sent by their keys from the project’s own page are told, those it held already among them', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/letters?tab=items');
	const dialog = page.getByRole('dialog', { name: 'Send items to this project' });
	const send = async (...keys: string[]): Promise<void> => {
		await page.getByRole('button', { name: 'Send items…' }).click();
		await dialog.getByRole('textbox', { name: 'Keys of the items' }).fill(keys.join('\n'));
		await dialog.getByRole('button', { name: 'Send items' }).click();
		await expect(dialog).toHaveCount(0);
	};
	await send('letter-007/0', 'letter-008/0');
	await expect(outcome(page)).toContainText('Sent 2 items.');
	await send('letter-008/0', 'letter-009/0');
	await expect(outcome(page)).toContainText('Sent 2 items: 1 new, 1 already in the project.');
});

/** The search page's send dialog, opened over the rows `harbour` answers. */
async function sendDialog(page: Page, project = 'letters') {
	await page.goto(`/datasets/lake~acme%24letters?project=${project}`);
	await page.getByRole('searchbox').fill('harbour');
	await page.keyboard.press('Enter');
	await footer(page, 'Results').getByRole('button', { name: 'Send 3 items to a project' }).click();
	return page.getByTestId('send-to-project');
}

test('a new choice of project starts with no label: a label is never carried into another project', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const dialog = await sendDialog(page);
	const label = dialog.getByLabel('Label every item as');
	// A class that is only drawn on an item is no label of a whole one, and the annotator refuses a send under it.
	await choose(dialog.getByTestId('send-project'), 'Sorting (acme)');
	await label.click();
	await expect(page.getByRole('option')).toHaveText(['No label: send them blank', 'letter', 'map']);
	await page.keyboard.press('Escape');
	await choose(dialog.getByTestId('send-project'), 'Letters (acme)');
	await choose(label, 'letter');
	// Three items are picked by eye: sampling is not offered, though the project samples.
	await choose(dialog.getByTestId('send-project'), 'Triage (acme)');
	await expect(dialog.getByRole('button', { name: /^Send only some/ })).toHaveCount(0);

	await choose(dialog.getByTestId('send-project'), 'Panel (acme)');
	await choose(dialog.getByTestId('send-project'), 'Letters (acme)');

	await expect(label).toHaveAccessibleName('Label every item as No label: send them blank');
	const posted = page.waitForRequest((req) => req.url().endsWith('/projects/letters/items'));
	await dialog.getByRole('button', { name: /^Send \d+ items$/ }).click();
	const items = ((await posted).postDataJSON() as { items: { prediction?: unknown }[] }).items;
	expect(items.every((item) => item.prediction === undefined)).toBe(true);
});

test('labels that would leave items nobody could label are not saved: the editor says which items and what would mark them', async ({
	consoleGuard,
	page,
	context,
}) => {
	await as(context, 'Manager');
	const door = /\/api\/annotator\/projects\/letters\/ontology$/;
	const why =
		'the labels were not changed, because of items nobody has started yet: the classes are marked as Rectangle, which cannot mark a text (note). A text needs a class marked as Tag or Text';
	consoleGuard.allowRefusal(409, door, 'the annotator refuses labels that cannot mark the items');
	await page.route(door, (route) =>
		route.fulfill({ status: 409, contentType: 'application/problem+json', json: { detail: why } }),
	);
	await page.goto('/projects/letters?tab=settings');
	await page.getByTestId('edit-ontology-trigger').click();
	const editor = page.getByTestId('edit-ontology');
	const classes = editor.getByLabel('Label classes');
	await classes.fill('figure');

	await editor.getByRole('button', { name: 'Save' }).click();

	await expect(editor.getByRole('alert')).toHaveText(why);
	await expect(classes).toHaveValue('figure');
});

test('a project whose classes cannot mark the items is no choice and is named with why, the page’s own first, also where no other can take them @journey-send', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const dialog = await sendDialog(page, 'sounds');
	const send = dialog.getByRole('button', { name: 'Send 3 items', exact: true });

	await expect(dialog.getByTestId('send-unmarkable')).toHaveText(
		'Interview turns (acme) cannot take pictures: its classes are segments only.',
	);
	await expect(send).toBeDisabled();
	await dialog.getByRole('button', { name: '1 project has no class for pictures' }).click();
	await expect(
		dialog.getByRole('list', { name: 'Projects with no class for pictures' }).getByRole('listitem'),
	).toHaveText([/^\s*Classes are segments only:\s+Interview turns \(acme\)/]);
	await dialog.getByTestId('send-project').click();
	await expect(page.getByRole('option', { name: /^Interview turns/ })).toHaveCount(0);
	await page.getByRole('option', { name: 'Letters (acme)' }).click();
	await expect(dialog.getByTestId('send-unmarkable')).toHaveCount(0);
	await expect(send).toBeEnabled();

	// Where no other project can take them, a new one is what is offered, and why the page's own is not is still said.
	await page.route(/\/api\/annotator\/projects\?.*can=can_send_items/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { projects: { project_id: string }[] };
		body.projects = body.projects.filter((p) => p.project_id === 'sounds');
		await route.fulfill({ response: answer, json: body });
	});
	await sendDialog(page, 'sounds');
	await expect(dialog.getByRole('radio', { name: 'New project' })).toBeChecked();
	await expect(dialog.getByTestId('send-unmarkable')).toContainText(
		'its classes are segments only',
	);
});

test('projects that could not be read are said, and the dialog stays on an existing project rather than offering a second one', async ({
	consoleGuard,
	page,
	context,
}) => {
	const list = /\/api\/annotator\/projects\?.*can=can_send_items/;
	consoleGuard.allowRefusal(503, list, 'the test’s annotator cannot read its projects');
	await as(context, 'Annotator');
	await page.route(list, (route) =>
		route.fulfill({ status: 503, json: { detail: 'the state store did not answer' } }),
	);
	const dialog = await sendDialog(page);

	await expect(
		dialog.getByText('The projects could not be read: acme: the state store'),
	).toBeVisible();
	await expect(dialog.getByRole('radio', { name: 'Existing project' })).toBeChecked();
});

test('a project created around a selection is made with its classes, and one whose send then fails is retried by sending alone, chosen @journey-send', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/projects\/[^/]+\/items/,
		'the test fails the send with a 503',
	);
	const who = await as(context, 'Annotator');
	const dialog = await sendDialog(page);
	// The first send after the create gets no answer the app can use.
	await page.route('**/api/annotator/projects/*/items', (route) =>
		route.fulfill({
			status: 503,
			json: { detail: 'the annotator could not reach its state store' },
		}),
	);
	await dialog.getByRole('radio', { name: 'New project' }).click();
	const title = 'Letters from the harbour office to the county governor, 1840 to 1861';
	await dialog.getByLabel('Title').fill(title);
	// The short name is the title's, and the person's own once they ask to change it.
	await expect(dialog.getByTestId('send-short')).toHaveText(
		'Its published table will be called letters-from-the-harbour-office-to-the-county',
	);
	await dialog.getByRole('button', { name: 'Change the short name' }).click();
	await expect(dialog.getByLabel('Short name')).toBeFocused();
	await dialog.getByLabel('Short name').fill('harbour-set');
	// A project with no classes would leave every item it is sent unclassable: the dialog asks for them first.
	const create = dialog.getByRole('button', { name: /^Create and send/ });
	const classes = dialog.getByTestId('send-new-classes');
	await classes.fill(', ');
	await create.click();
	await expect(classes).toBeFocused();
	await classes.fill('letter, map, letter');
	await dialog.getByLabel('Marked as', { exact: true }).click();
	await page.getByRole('option', { name: 'polygon' }).click();
	// Whoever labels needs to know how: the dialog asks, and says who reads it.
	const instructions = dialog.getByLabel('Instructions');
	await expect(instructions).toHaveAccessibleDescription(
		'Everyone who labels or reviews in the project reads them beside each item.',
	);
	await instructions.fill('Tag what the page is.');
	const createdBody = page.waitForRequest(
		(req) => req.method() === 'POST' && new URL(req.url()).pathname === '/api/annotator/projects',
	);
	await create.click();
	const made = (await createdBody).postDataJSON() as {
		slug: string;
		instructions: string;
		ontology: { classes: unknown[] };
	};
	expect(made.slug).toBe('harbour-set');
	expect(made.instructions).toBe('Tag what the page is.');
	expect(made.ontology.classes).toEqual([
		{ name: 'letter', tools: ['polygon'], required: false },
		{ name: 'map', tools: ['polygon'], required: false },
	]);
	await expect(dialog.getByTestId('send-error')).toHaveText(
		'the annotator could not reach its state store',
	);
	await page.unroute('**/api/annotator/projects/*/items');

	await expect(dialog.getByTestId('send-project')).toHaveAccessibleName(`Project ${title} (acme)`);
	// A name longer than the dialog is cut inside its field, and nothing of the dialog runs out of it.
	expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
	await dialog.getByRole('button', { name: /^Send \d+ items$/ }).click();

	await expect(dialog.getByTestId('send-done')).toBeVisible();
	const created = (await annotatorCalls(page, who)).filter(
		(c) => c.method === 'POST' && c.path === '/projects',
	);
	expect(created).toHaveLength(1);
	await dialog.getByRole('link', { name: 'Open the project' }).click();
	await expect(page.getByText('3 items, all unassigned')).toBeVisible();
});

test('a session that ended on the project page signs the person in again, never reading as a hidden project', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(401, /\/api\/annotator\/projects\//, 'the test ends the session');
	await as(context, 'Manager');
	await page.goto('/projects');
	await expect(page.getByRole('link', { name: /Letters/ })).toBeVisible();
	// Signed in, the tokens in memory; the project's read and its live stream are then refused as an ended session is,
	// until the person has gone to the issuer again.
	let refused = false;
	page.on('request', (req) => {
		if (new URL(req.url()).pathname === '/oidc/auth') refused = true;
	});
	await page.route(/\/api\/annotator\/projects\/letters(\/live)?$/, (route) => {
		if (refused) return route.fallback();
		return route.fulfill({
			status: 401,
			json: { detail: 'the token expired' },
			headers: { 'www-authenticate': 'DPoP error="invalid_token"' },
		});
	});
	await page.getByRole('link', { name: /Letters/ }).click();
	await expect(page.getByTestId('project-signin')).toBeVisible();
	const issuer = page.waitForRequest((req) => new URL(req.url()).pathname === '/oidc/auth');
	await page.getByTestId('session-prompt').getByRole('button', { name: 'Sign in again' }).click();
	await issuer;

	await expect(page.getByRole('heading', { level: 1, name: /Letters/ })).toBeVisible();
	await expect(page).toHaveURL(/\/projects\/letters/);
	await expect(page.getByText('that you can see')).toHaveCount(0);
});

test('the data manager filters, counts and sorts in the annotator, and its address restores the view', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	// One item in review was taken by the project's automatic acceptance and drawn for a check: its row says so, as the
	// other screens do.
	await page.route(/\/projects\/judging\/tasks\?/, async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as { details?: Record<string, unknown>[] };
		const drawn = body.details?.find((d) => d.state === 'in_review');
		if (drawn)
			drawn.auto_acceptance = {
				at: '2026-12-01T09:00:00Z',
				asked_by: 'user:alpha',
				threshold: 0.9,
				sample_rate: 0.1,
				checked: true,
				models: [{ model: 'stand-in-detector', version: 'stand-in.1' }],
				check: null,
			};
		await route.fulfill({ response: answer, json: body });
	});
	await page.goto('/projects/judging?tab=items');
	await expect(stateFilter(page, 'in_review')).toHaveAccessibleName('In review 3');
	await expect(stateFilter(page, 'accepted')).toHaveAccessibleName('Accepted 1');

	const filtered = page.waitForRequest((req) =>
		req.url().includes('/projects/judging/tasks?state=in_review'),
	);
	await stateFilter(page, 'in_review').click();
	await filtered;
	await page.getByRole('button', { name: 'Item', exact: true }).click();
	await expect(page).toHaveURL(/[?&]state=in_review.*&order=desc/);
	await page.reload();

	await expect(stateFilter(page, 'in_review')).toHaveAttribute('aria-pressed', 'true');
	await expect(page.getByTestId('filter-count')).toContainText('3 of 5 items match.');
	const rows = page
		.locator('[data-slot="data-table-card"]')
		.getByRole('row')
		.filter({ has: page.getByTestId('person') });
	await expect(rows).toHaveCount(3);
	// The newest item first, and each submitter by the name they last wrote under, their principal the tooltip.
	await expect(rows.first()).toContainText('Sam Else');
	await expect(rows.first().getByTitle('user:someone-else')).toHaveText('Sam Else');
	await expect(rows.nth(1)).toContainText('Bert Beta');
	await expect(rows.nth(2)).toContainText('Alma Alpha');
	await expect(rows.getByTestId('auto-accepted')).toHaveText(['check of an automatic acceptance']);
});

test('select all matching reads the filter a page at a time up to its cap and says so, and a date range reads the days it names', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	const offsets: string[] = [];
	page.on('request', (req) => {
		const url = new URL(req.url());
		if (url.pathname.endsWith('/projects/heap/tasks') && url.searchParams.get('limit') === '200')
			offsets.push(url.searchParams.get('offset') ?? '');
	});
	await page.goto('/projects/heap?tab=items');
	await page.getByRole('checkbox', { name: 'Select all rows' }).check();

	await page.getByTestId('select-all-matching').click();

	await expect(page.getByTestId('bulk-bar').getByRole('status').first()).toHaveText(
		'1,000 selected',
	);
	await expect(page.getByTestId('queue-notice')).toHaveText(
		'The filter matches 1,050 items: the first 1,000 are selected. Narrow the filter to act on the rest.',
	);
	expect(offsets).toEqual(['0', '200', '400', '600', '800']);
	await page.getByTestId('select-clear').click();
	await page.getByRole('button', { name: 'Filter by date: any date' }).click();
	await page.getByLabel('Which date the range reads').click();
	await expect(page.getByRole('option', { name: 'Sent' })).toBeVisible();
	// The date field and both ends of the range are changed in one task, each before the navigation the one before it
	// started has landed: none is lost to the address that navigation is still replacing.
	await page.evaluate(() => {
		const sent = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
			(o) => o.textContent?.trim() === 'Sent',
		);
		// The listbox selects on pointerup (bits-ui's select item).
		sent?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }));
		const dates = document.querySelector('[data-testid="filter-dates"]');
		for (const end of ['start', 'end']) {
			for (const [segment, digits] of [
				['day', '01'],
				['month', '11'],
				['year', '2026'],
			] as const) {
				const el = dates?.querySelector(
					`[data-slot="date-range-picker-${end}"] [data-segment="${segment}"]`,
				);
				if (!el) throw new Error(`no ${end} ${segment}`);
				for (const key of digits)
					el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
			}
		}
	});
	await expect(page).toHaveURL(/date=sent&since=2026-11-01&until=2026-11-01/);
	await expect(page.getByTestId('filter-count')).toHaveText(/^50 of 1,050\s+items match\./);
});

test('Annotate on an item nobody holds claims it and opens it on the canvas, ready to edit', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/letters?tab=items');

	await row(page, 'letter-001/0')
		.getByRole('button', { name: `Annotate ${NAMES['letter-001/0']}` })
		.click();

	await expect(page).toHaveURL(/\/projects\/letters\/tasks\/letters-t1/);
	await expect(page.getByTestId('task-panel-title')).toHaveText('Labeling');
	await expect(page.getByTestId('canvas-read-only')).toHaveCount(0);
});

test('a bulk assign over the items a filter matches assigns each one to the person named', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.goto('/projects/letters?tab=items&state=unassigned');
	const unassigned = page.getByRole('row').filter({ hasText: 'unassigned' });
	await expect(unassigned.first()).toBeVisible();
	const count = await unassigned.count();
	expect(count).toBeGreaterThan(0);
	await page.getByRole('checkbox', { name: 'Select all rows' }).check();

	await page.getByTestId('bulk-assign').click();
	await page.getByRole('dialog').getByRole('textbox', { name: 'Their principal' }).fill('kc~fay');
	await page.getByRole('dialog').getByRole('button', { name: 'Assign', exact: true }).click();

	await expect(outcome(page)).toContainText(
		`Assigned to fay: ${count} item${count === 1 ? '' : 's'}.`,
	);
	await expect(stateFilter(page, 'unassigned')).toHaveAccessibleName('Unassigned 0');
	await page.getByTestId('clear-filter').click();
	await expect(page.getByTitle(/^kc~fay: assigned by a manager/)).toHaveCount(count);
});

/** Put a second person in the first's world, with the role their own name says on its projects (`joinWorld`). */
async function join(page: Page, who: MockIdentity, host: MockIdentity): Promise<void> {
	const res = await page.request.post(
		`${EDGE}/api/viewer/__join?${new URLSearchParams({ sub: who.sub, of: host.sub })}`,
	);
	expect(res.ok()).toBe(true);
}

test('what one person claims, labels and submits is on another’s Items, Label and Review screens within two seconds, unasked @journey-label', async ({
	page,
	context,
	browser,
}) => {
	const annotator = await as(context, 'Annotator');
	const theirs = await browser.newContext();
	const reviewer = await as(theirs, 'Reviewer');
	await join(page, reviewer, annotator);
	const other = await theirs.newPage();
	await other.goto('/projects/sorting?tab=items');
	await expect(stateFilter(other, 'claimed')).toHaveAccessibleName('Claimed 2');
	// A page loaded again would lose this mark: what follows reaches the page as it stands, on each of its screens.
	await other.evaluate(() => ((window as unknown as { stayed: boolean }).stayed = true));
	/** What the other page asked of the project's items to show them, each the items it named (none: its whole page). */
	const listed: string[][] = [];
	other.on('request', (req) => {
		const url = new URL(req.url());
		if (url.pathname.endsWith('/projects/sorting/tasks') && /include=details/.test(url.search))
			listed.push(url.searchParams.getAll('task'));
	});
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	const WITHIN = { timeout: 2000 };

	// ITEMS. The annotator labels an item nobody holds, which claims it and saves its work. The first label is not
	// timed: measured 2026-12-04 in a browser just started, the other page's count changed 0.3 s after the label, and
	// from 0.15 s after that the timers of BOTH pages stood still for 2.97 s, ending at the same instant, with no long
	// task in either: the browser's own pause, which no later label repeated. The spec waits it out on the other page
	// (a timer, then two frames, none of which runs while the page stands still) before it times anything.
	await page.keyboard.press('1');
	await expect(stateFilter(other, 'claimed')).toHaveAccessibleName('Claimed 3');
	await other.evaluate(
		() =>
			new Promise<void>((resolve) =>
				setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())), 500),
			),
	);
	await page.keyboard.press('1');
	await expect(stateFilter(other, 'claimed')).toHaveAccessibleName('Claimed 4', WITHIN);
	await expect(stateFilter(other, 'unassigned')).toHaveAccessibleName('Unassigned 22');
	// Each change was read for the item it named, never by asking for the page again.
	expect(listed).toEqual([['sorting-00'], ['sorting-01']]);

	// LABEL. The next item the annotator labels leaves the list of what the reviewer may label.
	await openItems(other, 'To label');
	await expect(cellOf(other, 'sorting-02')).toBeVisible();
	await expect(cellOf(other, 'sorting-01')).toHaveCount(0);
	await page.keyboard.press('2');
	await expect(cellOf(other, 'sorting-02')).toHaveCount(0, WITHIN);

	// REVIEW. The annotator submits everything they hold: the three items just labelled and their own claim.
	await openItems(other, 'To review');
	await expect(other.getByTestId('review-waiting')).toHaveText('2 items wait for your review.');
	await page.keyboard.press('Control+a');
	await page.getByTestId('grid-bulk-submit').click();
	await expect(other.getByTestId('review-waiting')).toHaveText(
		'6 items wait for your review.',
		WITHIN,
	);

	// How many items each view holds follows when the project's counts are next read: a hundred times what the last reading
	// of them took, at most 15 s and a quarter (`seldom`), which a busy host reaches.
	await expect(
		other
			.getByRole('radiogroup', { name: 'Which items' })
			.getByRole('radio', { name: /^To review/ }),
	).toHaveAccessibleName('To review 6', { timeout: 20_000 });

	expect(await other.evaluate(() => (window as unknown as { stayed?: boolean }).stayed)).toBe(true);
	await expect(page.getByTestId('grid-notice')).toHaveText('Submitted for review: 4 items.');
	await theirs.close();
});

test('labeling a manager closes is said closed on another person’s open project and open item, unasked', async ({
	page,
	context,
	browser,
}) => {
	const manager = await as(context, 'Manager');
	const theirs = await browser.newContext();
	await join(page, await as(theirs, 'Annotator'), manager);
	const [project, item] = [await theirs.newPage(), await theirs.newPage()];
	await project.goto('/projects/pages?tab=items');
	await expect(project.getByTestId('project-state')).toHaveText('Labeling');
	await item.goto('/projects/pages/tasks/pages-t1');
	const status = item.getByRole('region', { name: 'Status' });
	await expect(status).toContainText('Project open for labeling');

	await page.goto('/projects/pages?tab=settings');
	await page.getByRole('button', { name: 'Close labeling' }).click();

	await expect(project.getByTestId('project-state')).toHaveText('Labeling closed');
	await expect(status).toContainText('Project closed for labeling');
	await theirs.close();
});

test('the status bar says that live updates are connected; with the stream stopped it says so and the page reads again when the reader comes back to the window, and by Refresh, until the stream is back', async ({
	consoleGuard,
	page,
	context,
}) => {
	const who = await as(context, 'Manager');
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/projects\/letters\/live$/,
		'the spec stops the live stream: the annotator refuses to open another',
	);
	const stream = (kind: 'fail' | 'clear') =>
		page.request.post(
			`${EDGE}/api/viewer/__fault?${new URLSearchParams({ sub: who.sub, path: '/projects/letters/live', kind })}`,
		);
	// The page's clock is the spec's to move: the feed waits longer before each attempt, and the spec does not.
	await page.clock.install();
	await page.goto('/projects/letters?tab=items');
	const claimed = stateFilter(page, 'claimed');
	const reads = (n: number) => `Claimed ${n}`;
	await expect(claimed).toHaveAccessibleName(reads(1));
	const bar = page.getByRole('region', { name: 'Status' });
	await expect(bar).toContainText('Live updates connected');
	// Said once, in the bar: the page above it carries no notice of its own, as the bar leaves the project's state to the
	// page's header.
	await expect(bar).not.toContainText('Project');
	await expect(page.getByText(/Live updates/)).toHaveCount(1);

	// The stream is cut on the way, and the annotator opens no other.
	await stream('fail');
	await page.request.post(`${EDGE}/api/viewer/__live-cut?sub=${encodeURIComponent(who.sub)}`);
	await expect(bar).toContainText('Live updates lost, reconnecting');
	await expect(page.getByText(/Live updates/)).toHaveCount(1);

	// The same person acts in another tab: nobody is told.
	const other = await context.newPage();
	await other.goto('/projects/letters?tab=items');
	const act = async (event: 'Claim' | 'Release', left: number, done: string): Promise<void> => {
		await (await step(row(other, 'letter-001/0'), event)).click();
		await expect(stateFilter(other, 'claimed')).toHaveAccessibleName(reads(left));
		// Said in the past, naming the item.
		await expect(outcome(other)).toContainText(new RegExp(`${done}: A [^:]+ · page \\d\\.`));
	};
	await act('Claim', 2, 'Claimed');
	await expect(claimed).toHaveAccessibleName(reads(1));

	await page.bringToFront();
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));

	await expect(claimed).toHaveAccessibleName(reads(2));
	await act('Release', 1, 'Released');
	const listed = page.waitForRequest(
		(req) =>
			req.url().includes('/projects/letters/tasks?') && req.url().includes('include=details'),
	);
	await page.getByRole('button', { name: 'Refresh' }).click();
	await listed;
	await expect(claimed).toHaveAccessibleName(reads(1));

	// The annotator opens streams again: the next attempt finds one, the notice goes, and changes are told again.
	await stream('clear');
	await page.clock.fastForward(40_000);
	await expect(bar).toContainText('Live updates connected');
	await act('Claim', 2, 'Claimed');
	await expect(claimed).toHaveAccessibleName(reads(2));
});

test('a manager changes the settings, switches on automatic acceptance, and reads what became of each model’s proposals', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.goto('/projects/letters?tab=settings');
	// Per model version, what people did with its proposals and how often a check overturned its acceptances (ADR 0031).
	const outcome = page.getByTestId('model-outcome');
	await expect(outcome).toContainText('stand-in-detector');
	await expect(outcome.getByTestId('outcome-kept')).toHaveText('9');
	await expect(outcome.getByTestId('outcome-changed')).toHaveText('3');
	await expect(outcome.getByTestId('outcome-removed')).toHaveText('1');
	await expect(outcome.getByTestId('outcome-auto')).toHaveText('16');
	// The labels a model accepted that still stand, beside the checks that overturned others.
	await expect(page.getByTestId('outcome-auto-header')).toHaveText('Accepted by model (standing)');
	await expect(outcome.getByTestId('outcome-overturn-rate')).toHaveText('1 (25 %)');
	await expect(page.getByTestId('settings-auto-accept-said')).toContainText(
		'Off unless a manager switches it on.',
	);
	await expect(page.getByTestId('settings-consensus')).toBeDisabled();
	await expect(
		page.getByText('Fixed: items were sent, each made into this many copies.'),
	).toBeVisible();
	await page.getByTestId('settings-title').fill('Harbour letters');
	await page
		.getByTestId('settings-instructions')
		.fill('Tag a page that is a letter, and only those.');
	await page.getByTestId('settings-auto-accept-on').getByRole('switch').click();
	await page.getByTestId('settings-auto-threshold').fill('0.9');
	await page.getByTestId('settings-auto-sample-rate').fill('0.05');

	const patched = page.waitForRequest(
		(req) => req.method() === 'PATCH' && req.url().endsWith('/api/annotator/projects/letters'),
	);
	await page.getByTestId('settings-title').fill('   ');
	await page.getByTestId('settings-save').click();
	await expect(page.getByTestId('settings-title')).toBeFocused();
	await page.getByTestId('settings-title').fill('Harbour letters');
	await page.getByTestId('settings-save').click();

	expect((await patched).postDataJSON()).toEqual({
		title: 'Harbour letters',
		instructions: 'Tag a page that is a letter, and only those.',
		auto_accept: { enabled: true, threshold: 0.9, sample_rate: 0.05 },
	});
	// Named as the rest of the app names a person, not by their principal.
	await expect(page.getByTestId('settings-auto-accept-said')).toContainText(
		'Last changed by Manager on',
	);
	await expect(page.getByRole('heading', { level: 1, name: /Harbour letters/ })).toBeVisible();
	await expect(page.getByTestId('instructions')).toContainText('and only those');
	await expect(page).toHaveURL(/tab=settings/);
});

/** The reader comes back to the page's window, which reads the project again. */
async function returnTo(page: Page): Promise<void> {
	await page.bringToFront();
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

test('a save of the settings sends what the reader changed, never what a colleague changed while the form was open', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.goto('/projects/letters?tab=settings');
	await expect(page.getByTestId('settings-title')).toHaveValue('Letters');
	const save = page.getByTestId('settings-save');
	await expect(save).toBeDisabled();
	// A field put back as it was is no change.
	await page.getByTestId('settings-title').fill('Letters and maps');
	await expect(save).toBeEnabled();
	await page.getByTestId('settings-title').fill('Letters');
	await expect(save).toBeDisabled();
	await page.getByTestId('settings-instructions').fill('Tag a page that is a letter.');
	await page.getByTestId('settings-auto-sample-rate').fill('0.2');

	// Another window renames the project and switches the automatic acceptance on, and the first page reads the project
	// again when its reader comes back to it.
	const other = await context.newPage();
	await other.goto('/projects/letters?tab=settings');
	await other.getByTestId('settings-title').fill('Harbour letters');
	await other.getByTestId('settings-auto-accept-on').getByRole('switch').click();
	await other.getByTestId('settings-save').click();
	await expect(other.getByTestId('settings-save')).toBeDisabled();
	await returnTo(page);
	await expect(page.getByRole('heading', { level: 1, name: /Harbour letters/ })).toBeVisible();

	// The form shows the title as it stands now, and what the reader typed is still there.
	await expect(page.getByTestId('settings-title')).toHaveValue('Harbour letters');
	await expect(page.getByTestId('settings-instructions')).toHaveValue(
		'Tag a page that is a letter.',
	);
	const patched = page.waitForRequest(
		(req) => req.method() === 'PATCH' && req.url().endsWith('/api/annotator/projects/letters'),
	);
	await save.click();

	expect((await patched).postDataJSON()).toEqual({
		instructions: 'Tag a page that is a letter.',
		auto_accept: { sample_rate: 0.2 },
	});
	await expect(save).toBeDisabled();
	await expect(page.getByTestId('settings-title')).toHaveValue('Harbour letters');
	await expect(page.getByTestId('settings-auto-accept-on').getByRole('switch')).toBeChecked();
	await expect(page.getByTestId('settings-auto-sample-rate')).toHaveValue('0.2');
});

test('the settings show what was saved though the page could not read the project again after it', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/projects\/letters$/,
		'the test fails the read that overtakes the one after the save',
	);
	await as(context, 'Manager');
	await page.goto('/projects/letters?tab=settings');
	const title = page.getByTestId('settings-title');
	await title.fill('Harbour letters');
	const reads: Route[] = [];
	await page.route('**/api/annotator/projects/letters', (route) =>
		route.request().method() === 'GET' ? void reads.push(route) : route.continue(),
	);
	await page.getByTestId('settings-save').click();
	await expect.poll(() => reads.length).toBe(1);

	// The reader comes back to the window while the project is read after the save: the later read stands, and fails.
	await returnTo(page);
	await expect.poll(() => reads.length).toBe(2);
	await reads[1]!.fulfill({
		status: 503,
		contentType: 'application/problem+json',
		body: JSON.stringify({ detail: 'the state store does not answer' }),
	});
	await expect(page.getByTestId('live-behind')).toContainText('the state store does not answer');
	await reads[0]!.continue();

	await expect(title).toHaveValue('Harbour letters');
	await expect(page.getByTestId('settings-save')).toBeDisabled();
});

test('the classes a colleague changed while the editor was open are named before a save replaces them', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.goto('/projects/letters?tab=settings');
	await page.getByTestId('edit-ontology-trigger').click();
	const editor = page.getByTestId('edit-ontology');
	await editor.getByLabel(/Label classes/).fill('letter, seal');
	await expect(editor.getByRole('status')).toHaveCount(0);

	const other = await context.newPage();
	await other.goto('/projects/letters?tab=settings');
	await other.getByTestId('edit-ontology-trigger').click();
	await other
		.getByTestId('edit-ontology')
		.getByLabel(/Label classes/)
		.fill('letter, map, stamp');
	await other.getByTestId('edit-ontology').getByRole('button', { name: 'Save' }).click();
	await expect(other.getByTestId('label-taxonomy')).toContainText('stamp');

	await returnTo(page);
	await expect(editor.getByRole('status')).toHaveText(
		'Someone changed the classes while this was open. They are now letter, map, stamp. Saving replaces them with yours.',
	);
	await expect(editor.getByLabel(/Label classes/)).toHaveValue('letter, seal');
});

test('a save of the classes keeps what the reader left alone as it stands now, a class’s colour among it, and is no one else’s change', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	await page.goto('/projects/letters?tab=settings');
	await page.getByTestId('edit-ontology-trigger').click();
	const editor = page.getByTestId('edit-ontology');
	await editor.getByLabel(/Label classes/).fill('letter, seal');
	const other = await context.newPage();
	await other.goto('/projects/letters?tab=settings');
	await other.getByTestId('edit-ontology-trigger').click();
	const theirs = other.getByTestId('edit-ontology');
	await theirs.getByRole('checkbox', { name: 'Every class is required' }).click();
	await theirs.getByRole('button', { name: 'Save' }).click();
	await expect(theirs).toHaveCount(0);
	await returnTo(page);
	await expect(editor.getByRole('checkbox', { name: 'Every class is required' })).toBeChecked();

	// The page reads the project again before the answer to the save comes.
	let answer = (): void => {};
	const answered = new Promise<void>((resolve) => (answer = resolve));
	await page.route('**/projects/letters/ontology', async (route) => {
		const response = await route.fetch();
		await answered;
		await route.fulfill({
			response,
			json: { ...(await response.json()), suggestions_unlabelled: 2 },
		});
	});
	const patched = page.waitForRequest('**/projects/letters/ontology');
	await editor.getByRole('button', { name: 'Save' }).click();
	expect((await patched).postDataJSON()).toMatchObject({
		ontology: {
			kind: 'image-classification',
			classes: [
				{ name: 'letter', colour: '#2a7f62', tools: ['tag'], required: true },
				{ name: 'seal', tools: ['tag'], required: true },
			],
		},
	});
	// A return right after another reads nothing: the reader comes back until one does.
	await expect(async () => {
		await returnTo(page);
		await expect(page.getByTestId('label-taxonomy')).toContainText('seal', { timeout: 500 });
	}).toPass();
	await expect(editor.getByRole('status')).toHaveCount(0);
	answer();
	await expect(editor).toHaveCount(0);
	await expect(
		page.getByText('The labels are saved. 2 suggestions lost a label the project no longer has.'),
	).toBeVisible();
});

// THE JUDGE (ADR 0026): `vetting` names the stand-in judge, which doubts every caption (suggesting a figure) and an item
// nobody labelled; `appeals` names the stand-in that fails every ask (`e2e/mock-projects.ts`).
const judgeAsks = async (page: Page, who: MockIdentity): Promise<Call[]> =>
	(await annotatorCalls(page, who)).filter(
		(c) => c.method === 'POST' && c.path.startsWith('/api/judge/'),
	);
const DOUBT = "the stand-in judge doubts every 'caption': it would say 'figure'";
/** An item's name in the lists, by its key; a key with no name is a mistake in the spec. */
const nameOf = (key: string): string => {
	const name = NAMES[key];
	if (name === undefined) throw new Error(`no item is named for ${key}`);
	return name;
};

test('the review tab asks the judge about the items it has not read, then lists the flagged first with what it disagreed with and the model that judged', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Reviewer');
	await page.goto('/projects/vetting?tab=review');

	await expect(page.getByTestId('review-judge')).toHaveText(
		'Checked by stand-in-judge: 3 flagged, 1 clear.',
	);
	// The three items no judge had read were asked about once each; the one judged at its submit was not.
	expect((await judgeAsks(page, who)).map((c) => [c.path, c.status]).sort()).toEqual([
		['/api/judge/letter-001/0', 200],
		['/api/judge/letter-001/1', 200],
		['/api/judge/letter-002/0', 200],
	]);
	// Flagged first, each the longest waiting first, then the clear one.
	const items = page.getByTestId('review-list').locator(':scope > li');
	await expect(items).toHaveCount(4);
	await expect(items.nth(0)).toContainText(nameOf('letter-001/1'));
	await expect(items.nth(0).getByTestId('judge-flagged')).toContainText('Flagged');
	await expect(items.nth(0).getByTestId('judge-flag')).toHaveText(
		`A label: ${DOUBT} (suggests figure)`,
	);
	await expect(items.nth(0).getByTestId('judge-by')).toHaveText(
		'checked by stand-in-judge stand-in.1',
	);
	await expect(items.nth(1)).toContainText(nameOf('letter-002/0'));
	await expect(items.nth(1).getByTestId('judge-flag')).toHaveText(
		'Whole item: nothing is labelled on this item',
	);
	await expect(items.nth(2)).toContainText(nameOf('map-003/0'));
	await expect(items.nth(2).getByTestId('judge-flagged')).toBeVisible();
	await expect(items.nth(3)).toContainText(nameOf('letter-001/0'));
	await expect(items.nth(3).getByTestId('judge-flagged')).toHaveCount(0);
	await expect(items.nth(3).getByTestId('judge-clear')).toHaveText(
		'Nothing flagged, checked by stand-in-judge stand-in.1',
	);
	// The pass starts at the first flagged item.
	await expect(page.getByTestId('review-start')).toHaveAttribute(
		'href',
		/\/projects\/vetting\/tasks\/vetting-b\?/,
	);
});

test('a project with no judge lists its review as it does without one, and says quietly that it has none', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Reviewer');
	await page.goto('/projects/judging?tab=review');

	await expect(page.getByTestId('review-judge')).toHaveText('This project has no checking model.');
	await expect(page.getByTestId('review-waiting')).toHaveText('3 items wait for your review.');
	await expect(page.getByTestId('review-list').getByTestId('person')).toHaveText([
		'Alma Alpha',
		'Bert Beta',
		'Sam Else',
	]);
	await expect(page.getByTestId('review-start')).toHaveAttribute(
		'href',
		/\/projects\/judging\/tasks\/judging-a\?of=3&pass=review$/,
	);
	await expect(page.getByTestId('review-list').getByTestId(/^judge-/)).toHaveCount(0);
	expect(await judgeAsks(page, who)).toEqual([]);
});

test('a judge that fails is said unavailable, is asked once per item and no more, and the list still works', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(502, /\/api\/annotator\/api\/judge\//, 'the test makes the judge fail');
	const who = await as(context, 'Reviewer');
	await page.goto('/projects/appeals?tab=review');

	await expect(page.getByTestId('review-judge')).toHaveText(
		'The checking model is unavailable: the model endpoint failed (500): stand-in-failing fails every ask',
	);
	const items = page.getByTestId('review-list').locator(':scope > li');
	await expect(items).toHaveCount(4);
	await expect(items.getByTestId('judge-unread')).toHaveCount(4);
	await expect(page.getByTestId('review-start')).toBeVisible();
	// The four unread items went out at once, each failing alike.
	expect((await judgeAsks(page, who)).map((c) => c.status)).toEqual([502, 502, 502, 502]);
	// A judge that failed is asked no more: the list read again by Refresh asks nothing.
	const reread = page.waitForResponse(
		(res) => res.url().includes('/projects/appeals/tasks?') && res.request().method() === 'GET',
	);
	await page.getByRole('button', { name: 'Refresh' }).click();
	await reread;
	await expect(items.getByTestId('judge-unread')).toHaveCount(4);
	expect(await judgeAsks(page, who)).toHaveLength(4);

	// A deployment that names no model endpoint: the listing says why, and nothing is asked.
	await faultOn(page, who, '/api/assist/models', 'no-endpoint');
	await page.reload();
	await expect(page.getByTestId('review-judge')).toHaveText(
		'The checking model is unavailable: assist is unavailable: this deployment names no model endpoint',
	);
	await expect(items).toHaveCount(4);
	expect(await judgeAsks(page, who)).toHaveLength(4);
});

test('an item refused for itself stays not judged and is asked no more, while the rest are judged and the judge is not called unavailable', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/api\/judge\//,
		'the test refuses one item’s judgement',
	);
	const who = await as(context, 'Reviewer');
	// The first item leaves review while its judge is asked.
	await faultOn(page, who, '/api/judge/letter-001/0', 'left-review');
	await page.goto('/projects/vetting?tab=review');

	await expect(page.getByTestId('review-judge')).toHaveText(
		'Checked by stand-in-judge: 3 flagged, 0 clear, 1 not checked.',
	);
	const items = page.getByTestId('review-list').locator(':scope > li');
	await expect(items.nth(3)).toContainText(nameOf('letter-001/0'));
	await expect(items.nth(3).getByTestId('judge-unread')).toHaveText('Not checked yet');
	// Asked once each: the list read again after the others were judged does not ask the refused one again.
	expect((await judgeAsks(page, who)).map((c) => [c.path, c.status]).sort()).toEqual([
		['/api/judge/letter-001/0', 409],
		['/api/judge/letter-001/1', 200],
		['/api/judge/letter-002/0', 200],
	]);
});

test('a submit that lands in review asks the project’s judge about the item, and a project with none is not asked', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	// A project with no judge first: its submit asks nothing.
	await page.goto('/projects/letters?tab=items&state=claimed');
	await (await step(row(page, 'letter-001/1'), /^Submit/)).click();
	await expect(row(page, 'letter-001/1')).toHaveCount(0);

	await page.goto('/projects/vetting?tab=items&state=claimed');
	await (await step(row(page, 'letter-001/0'), /^Submit/)).click();
	await expect(row(page, 'letter-001/0')).toHaveCount(0);
	// The one ask is the judging project's: none came of the first submit, a page and a submit earlier.
	await expect
		.poll(async () => (await judgeAsks(page, who)).map((c) => [c.path, c.status]))
		.toEqual([['/api/judge/letter-001/0', 200]]);
});

test('sending a flagged item back from the items table or the grid asks whether the judge was right, and only an untick says no, for the flagged items alone', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	const fired: Record<string, unknown> = {};
	page.on('request', (req) => {
		const at = /\/tasks\/([\w-]+)\/events$/.exec(new URL(req.url()).pathname);
		if (at?.[1] && req.method() === 'POST') fired[at[1]] = req.postDataJSON();
	});
	// The items table: `vetting-d` was flagged at its submit.
	await page.goto('/projects/vetting?tab=items');
	await (await step(row(page, 'map-003/0'), 'Send back…')).click();
	const form = page.getByTestId('items-send-back');
	await expect(form.getByRole('heading')).toHaveText(`Send back ${NAMES['map-003/0']}`);
	const question = form.getByTestId('send-back-judge');
	await expect(question).toHaveText('The checking model was right');
	await expect(question.getByRole('checkbox')).toBeChecked();
	await question.getByRole('checkbox').click();
	await form.getByRole('textbox').fill('The caption is a figure after all? No.');
	await form.getByRole('button', { name: 'Send back' }).click();
	await expect(row(page, 'map-003/0')).toContainText('Changes requested');
	expect(fired['vetting-d']).toEqual({
		event: 'request_changes',
		message: 'The caption is a figure after all? No.',
		judge_agreed: false,
	});

	// The grid: once To review has had the rest judged, one note over an item found clear and one flagged, the
	// question left ticked: nothing is said of the flag.
	await page.goto('/projects/vetting?tab=review');
	await expect(page.getByTestId('review-judge')).toHaveText(
		'Checked by stand-in-judge: 2 flagged, 1 clear.',
	);
	await page.goto('/projects/vetting?tab=review&as=grid');
	await cellOf(page, 'vetting-a').click();
	await page.keyboard.press('Shift+ArrowRight');
	await expect(page.getByTestId('grid-bulk-request_changes')).toHaveText('Send back 2');
	await page.getByTestId('grid-bulk-request_changes').click();
	const gridForm = page.getByTestId('grid-send-back');
	await expect(gridForm.getByRole('heading')).toHaveText('Send back 2 items');
	await expect(gridForm.getByTestId('send-back-judge')).toHaveText('The checking model was right');
	await gridForm.getByRole('textbox').fill('Look again.');
	await gridForm.getByRole('button', { name: 'Send back' }).click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Sent back: 2 items.');
	expect(fired['vetting-a']).toEqual({ event: 'request_changes', message: 'Look again.' });
	expect(fired['vetting-b']).toEqual({ event: 'request_changes', message: 'Look again.' });
});

test('a manager names the project’s judge from the endpoint’s judges and clears it, and a judge the endpoint does not serve stays to be cleared', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Manager');
	await page.goto('/projects/letters?tab=settings');
	const judge = page.getByLabel('Checking model', { exact: true });
	// The models that judge labels, and no other.
	await judge.click();
	await expect(page.getByRole('option')).toHaveText([
		'No checking model',
		'Stand-in that never answers (stand-in-slow)',
		'Stand-in that fails (stand-in-failing)',
		'Stand-in judge (stand-in-judge)',
	]);
	await page.keyboard.press('Escape');
	const patched = () =>
		page.waitForRequest(
			(req) => req.method() === 'PATCH' && req.url().endsWith('/api/annotator/projects/letters'),
		);

	let sent = patched();
	await choose(judge, 'Stand-in judge (stand-in-judge)');
	await page.getByTestId('settings-save').click();
	expect((await sent).postDataJSON()).toEqual({ judge_model: 'stand-in-judge' });
	await expect(outcome(page)).toContainText('The settings are saved.');

	sent = patched();
	await choose(judge, 'No checking model');
	await page.getByTestId('settings-save').click();
	expect((await sent).postDataJSON()).toEqual({ judge_model: '' });

	// With no model endpoint, why is said, and the judge the project names is still offered so it can be cleared.
	await faultOn(page, who, '/api/assist/models', 'no-endpoint');
	await page.goto('/projects/vetting?tab=settings');
	await expect(page.getByTestId('settings-judge-reason')).toHaveText(
		'Assist is unavailable: this deployment names no model endpoint.',
	);
	await expect(judge).toHaveAccessibleName(
		'Checking model stand-in-judge (not served by the model endpoint now)',
	);
	await judge.click();
	await expect(page.getByRole('option')).toHaveText([
		'No checking model',
		'stand-in-judge (not served by the model endpoint now)',
	]);
});

test('someone who may not change the judge reads the judge the project names, never said to be unserved by models nobody read', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await page.goto('/projects/vetting?tab=settings');
	const judge = page.getByLabel('Checking model', { exact: true });
	await expect(judge).toHaveAccessibleName('Checking model stand-in-judge');
	await expect(judge).toBeDisabled();
	await expect(page.getByTestId('settings-judge-reason')).toHaveCount(0);
});

// ONE SCREEN OF ITEMS: what waits for the reader is where it opens, each view says how many it holds.
test('a project opens on what waits for its reader, and stays there while the numbers change', async ({
	page,
	browser,
	context,
}) => {
	await as(context, 'Reviewer');
	await page.goto('/projects/sorting');
	const views = page.getByRole('radiogroup', { name: 'Which items' }).getByRole('radio');
	await expect(page).toHaveURL(/\?tab=review$/);
	await expect(views).toHaveText([/^To label\s*25$/, /^To review\s*2$/, /^Labeled/, /^All\s*28$/]);
	await expect(page.getByTestId('review-waiting')).toHaveText('2 items wait for your review.');
	// The same two as pictures, judged many at once, and back.
	await page.getByRole('radio', { name: 'Pictures' }).click();
	await expect(grid(page).getByRole('gridcell')).toHaveCount(2);
	await page.goBack();
	await expect(page.getByTestId('review-list')).toBeVisible();

	// An annotator's opens on the items they may label, where a class labels a whole item at a key.
	const theirs = await browser.newContext();
	const other = await theirs.newPage();
	await as(theirs, 'Annotator');
	await other.goto('/projects/sorting');
	await expect(other).toHaveURL(/\?tab=label$/);
	await expect(grid(other)).toBeVisible();
	await theirs.close();

	// Nothing left to review leaves the reviewer where they are.
	await page.getByRole('radio', { name: 'Pictures' }).click();
	await cellOf(page, 'sorting-review-a').click();
	await page.keyboard.press('Control+a');
	await page.getByTestId('grid-bulk-accept').click();
	await expect(views.nth(1)).toHaveText(/^To review\s*0$/);
	await expect(page).toHaveURL(/tab=review/);
});

test('where no class labels a whole item, the items to label are a list that leads to the canvas', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/films');
	await expect(page).toHaveURL(/\?tab=label$/);
	await expect(page.getByRole('radio', { name: 'List' })).toBeChecked();
	await expect(page.getByRole('table')).toBeVisible();
	// Shown as pictures they are worked many at once all the same, and nothing there says what cannot be done.
	await page.getByRole('radio', { name: 'Pictures' }).click();
	await expect(page.getByTestId('grid-no-labels')).toHaveText(
		'Open an item to label it on the canvas, or select several to submit them together.',
	);
	// Each view is come back to as it was last shown.
	await page.getByRole('radio', { name: /^All/ }).click();
	await expect(page.getByTestId('label-grid')).toHaveCount(0);
	await page.getByRole('radio', { name: /^To label/ }).click();
	await expect(page.getByRole('radio', { name: 'Pictures' })).toBeChecked();
	await page.getByRole('radio', { name: 'List' }).click();
	await page.getByRole('button', { name: 'Start labeling' }).click();
	await expect(page).toHaveURL(/\/projects\/films\/tasks\//);
	await expect(page.getByTestId('task-panel')).toBeVisible();
});

// THE BULK-LABELING GRID (`?tab=label`): the `sorting` project's items open to the reader, labelled from the keyboard.
const grid = (page: Page) => page.getByTestId('label-grid');
/** Every text the element ``selector`` shows from now on, each time it changes, until it leaves the page. */
async function watchText(page: Page, selector: string): Promise<() => Promise<string[]>> {
	await page.evaluate((sel) => {
		const seen: string[] = [];
		(window as unknown as { shownTexts: string[] }).shownTexts = seen;
		const note = (): void => {
			const text = document.querySelector(sel)?.textContent?.trim();
			if (text && seen.at(-1) !== text) seen.push(text);
		};
		new MutationObserver(note).observe(document.body, {
			subtree: true,
			childList: true,
			characterData: true,
		});
	}, selector);
	return () => page.evaluate(() => (window as unknown as { shownTexts: string[] }).shownTexts);
}
const cellOf = (page: Page, task: string) =>
	page.locator(`[data-testid="grid-cell"][data-task="${task}"]`);
const labelsOf = (page: Page, task: string) => cellOf(page, task).getByTestId('grid-cell-labels');

test('the grid labels items by keyboard alone, each claimed and saved on its own, and a reload comes back to the item in focus @journey-bulk', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');

	// The reader's own claim and the 24 nobody holds; neither another's claim nor work in review.
	await expect(grid(page).getByRole('gridcell')).toHaveCount(25);
	await expect(cellOf(page, 'sorting-theirs')).toHaveCount(0);
	await expect(
		page.getByTestId('grid-palette').getByRole('button', { name: /letter/ }),
	).toHaveAttribute('aria-keyshortcuts', '1');
	await expect(page.getByTestId('grid-canvas-classes')).toHaveText(
		'Labelled on the canvas, one item at a time: stamp (Rectangle).',
	);

	await cellOf(page, 'sorting-00').focus();
	// A digit labels the item in focus and moves on: letter, then map.
	await page.keyboard.press('1');
	await page.keyboard.press('2');
	await expect(cellOf(page, 'sorting-02')).toBeFocused();
	// Shift with an arrow selects from the item in focus; a digit labels the selection.
	for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
	await expect(grid(page).locator('[aria-selected="true"]')).toHaveCount(4);
	await page.keyboard.press('1');

	await expect(labelsOf(page, 'sorting-00')).toHaveText('letter');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('map');
	for (const id of ['sorting-02', 'sorting-03', 'sorting-04', 'sorting-05'])
		await expect(labelsOf(page, id)).toHaveText('letter');
	await expect(page.getByTestId('grid-notice')).toHaveText('Labelled letter: 4 changed.');
	await expect(cellOf(page, 'sorting-05')).toHaveAttribute('aria-label', /labelled letter/);
	// One claim and one save per item, each through its own door.
	const calls = await annotatorCalls(page, who);
	const claims = calls.filter(
		(c) => c.method === 'POST' && /^\/tasks\/sorting-\d+\/events$/.test(c.path),
	);
	const saves = calls.filter((c) => c.method === 'POST' && c.path.startsWith('/api/annotations/'));
	expect([
		claims.length,
		saves.length,
		[...claims, ...saves].every((c) => c.status === 200),
	]).toEqual([6, 6, true]);

	await expect(page).toHaveURL(/[?&]at=sorting-05/);
	await page.reload();
	await expect(cellOf(page, 'sorting-05')).toHaveAttribute('tabindex', '0');
	await expect(labelsOf(page, 'sorting-05')).toHaveText('letter');
	// An address naming an item no longer listed falls back to the first listed item, and says so in the address.
	await page.goto('/projects/sorting?tab=label&at=sorting-theirs');
	await expect(cellOf(page, 'sorting-00')).toHaveAttribute('tabindex', '0');
	await expect(page).toHaveURL(/[?&]at=sorting-00/);
	// An address reached in the app, with the grid already open and an item in focus, names the item to focus too; and
	// one naming an item no longer listed gives way to the item at the focus's place, in the address as well.
	await cellOf(page, 'sorting-03').click();
	await inApp(page, '/projects/sorting?tab=label&at=sorting-07&via=one');
	await expect(cellOf(page, 'sorting-07')).toHaveAttribute('tabindex', '0');
	await inApp(page, '/projects/sorting?tab=label&at=sorting-theirs&via=two');
	await expect(page).toHaveURL(/[?&]at=sorting-07(&|$)/);
	await expect(cellOf(page, 'sorting-07')).toHaveAttribute('tabindex', '0');
});

/** Follow a link to ``href`` inside the app, as a click on one does: the page is not loaded again. */
async function inApp(page: Page, href: string): Promise<void> {
	await page.evaluate((to) => {
		const link = document.createElement('a');
		link.href = to;
		document.body.append(link);
		link.click();
		link.remove();
	}, href);
	// Each link names itself (`via=`), which the grid keeps among the address's other names: the navigation is over once
	// the address carries it.
	await page.waitForURL(
		(url) => url.searchParams.get('via') === new URL(href, url).searchParams.get('via'),
	);
}

test('the grid’s help is there until it is put away, stays away after a reload, and comes back when asked', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	const help = page.getByRole('region', { name: 'How the grid works' });
	await expect(help).toBeVisible();

	await help.getByRole('button', { name: 'Put the help away' }).click();
	await expect(help).toHaveCount(0);
	await page.reload();
	await expect(grid(page).getByRole('gridcell')).toHaveCount(25);
	await expect(help).toHaveCount(0);
	// Its words stay the grid's description.
	await expect(grid(page)).toHaveAccessibleDescription(/^1–9: Label it/);

	await page.getByRole('button', { name: 'Help', exact: true }).click();
	await expect(help).toBeVisible();
});

test('how to label opens over the grid the first time a person labels in a project, leaves the grid its keys, and stands closed on the canvas after', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const lines = Array.from({ length: 20 }, (_, i) => `Rule ${i + 1}: tag what the page is.`);
	await page.route(/\/api\/annotator\/projects\/sorting$/, async (route) => {
		const answer = await route.fetch();
		const detail = (await answer.json()) as {
			project: { instructions: string; ontology: { classes: Record<string, unknown>[] } };
		};
		detail.project.instructions = lines.join('\n');
		detail.project.ontology.classes[0]!['meaning'] = 'A page someone wrote to someone.';
		await route.fulfill({ response: answer, json: detail });
	});
	await page.goto('/projects/sorting?tab=label&at=sorting-00');
	const guide = page.getByTestId('task-guide');
	const name = guide.getByRole('button', { name: 'How to label' });
	await expect(name).toHaveAttribute('aria-expanded', 'true');
	await expect(guide.locator(':focus')).toHaveCount(0);
	// The guide says the instructions, so the page's header does not.
	await expect(page.getByTestId('instructions')).toHaveCount(0);

	// Long instructions are their first lines, so what the classes mean follows closely.
	const instructions = guide.getByTestId('guide-instructions');
	const height = async () => (await instructions.boundingBox())?.height ?? 0;
	await expect(guide.getByRole('button', { name: 'Show all' })).toBeVisible();
	const cut = await height();
	await expect(guide.getByRole('definition')).toHaveText('A page someone wrote to someone.');
	await guide.getByRole('button', { name: 'Show all' }).click();
	expect(await height()).toBeGreaterThan(cut * 3);
	await guide.getByRole('button', { name: 'Show less' }).click();
	expect(await height()).toBeCloseTo(cut, 1);

	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('1');
	await expect(labelsOf(page, 'sorting-00')).toHaveText('letter');
	await expect(name).toHaveAttribute('aria-expanded', 'true');

	await page.goto('/projects/sorting/tasks/sorting-00');
	await expect(page.getByTestId('annotation-sidebar')).toBeVisible();
	await expect(name).toHaveAttribute('aria-expanded', 'false');
	await name.click();
	await expect(instructions).toBeVisible();
});

test('the grid undoes and redoes its last label, and clears one, each on the revision the item was left at @journey-bulk', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('1');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('letter');
	// Alt with a digit adds a label beside the one held.
	await page.keyboard.press('Alt+2');
	await expect(labelsOf(page, 'sorting-01')).toHaveText(/letter\s*map/);

	await page.keyboard.press('Control+z');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('letter');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 2 of 2 (Toggled map): 2 changed.',
	);
	await expect(page.getByTestId('grid-redo')).toHaveAttribute(
		'aria-keyshortcuts',
		'Control+Shift+Z Meta+Shift+Z Control+Y Meta+Y',
	);
	await page.keyboard.press('Control+Shift+z');
	await expect(labelsOf(page, 'sorting-00')).toHaveText(/letter\s*map/);

	await page.keyboard.press('Escape');
	await expect(grid(page).locator('[aria-selected="true"]')).toHaveCount(0);
	await page.keyboard.press('Delete');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('no label');
	await expect(labelsOf(page, 'sorting-00')).toHaveText(/letter\s*map/);
});

test('a label over a selection one item of which was released meanwhile labels the rest and names the one refused', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/api\/annotations\//,
		'the test releases an item meanwhile, so its label is refused',
	);
	await as(context, 'Annotator');
	// Told of the release, the grid would claim the item again before it labels it.
	const tell = await untold(page, 'sorting');
	await page.goto('/projects/sorting?tab=label');
	await expect(cellOf(page, 'sorting-mine')).toBeVisible();
	await cellOf(page, 'sorting-22').click();
	await cellOf(page, 'sorting-mine').click({ modifiers: ['Shift'] });
	await expect(grid(page).locator('[aria-selected="true"]')).toHaveCount(3);
	// The same person releases their claim in another tab (the mock keeps one world per person).
	const other = await context.newPage();
	await other.goto('/projects/sorting?tab=items&state=claimed');
	await (
		await step(
			other
				.getByRole('row')
				.filter({ has: other.getByTestId('row-actions') })
				.first(),
			'Release',
		)
	).click();
	await expect(stateFilter(other, 'claimed')).toHaveAccessibleName('Claimed 1');

	await page.getByTestId('grid-label-map').click();

	await expect(page.getByTestId('grid-notice')).toContainText(
		'Labelled map: 2 changed, 1 refused.',
	);
	await expect(page.getByTestId('grid-refusals')).toHaveText(
		'this item is unassigned — its shapes take edits only while it is claimed or in review (1): A map of the harbour · page 1',
	);
	await expect(labelsOf(page, 'sorting-22')).toHaveText('map');
	await expect(labelsOf(page, 'sorting-23')).toHaveText('map');
	await expect(labelsOf(page, 'sorting-mine')).toHaveText('no label');
	const refused = cellOf(page, 'sorting-mine').getByTestId('grid-cell-refused');
	await expect(refused).toBeVisible();
	// A refusal longer than the cell's two lines is read whole on the cell in focus.
	await cellOf(page, 'sorting-mine').focus();
	expect(await refused.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
	await tell();
	// The item moves on in the other tab (claimed again there): the refusal said of it no longer stands.
	await other.goto('/projects/sorting?tab=label');
	await other.locator('[data-testid="grid-cell"][data-task="sorting-mine"]').click();
	await other.getByTestId('grid-bulk-claim').click();
	await expect(other.getByTestId('grid-notice')).toHaveText('Claimed: 1 item.');
	await page.getByRole('button', { name: 'Refresh' }).click();
	await expect(cellOf(page, 'sorting-mine').getByText('Claimed', { exact: true })).toBeVisible();
	await expect(refused).toHaveCount(0);
});

test('the labelled items are submitted together, each answered, and the items tab counts them', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('2');
	await expect(labelsOf(page, 'sorting-02')).toHaveText('map');
	await page.keyboard.press('Control+a');

	// Submit is offered for the items the reader holds: the three just labelled (and claimed) and their own claim.
	await page.getByTestId('grid-bulk-submit').click();

	await expect(page.getByTestId('grid-notice')).toHaveText('Submitted for review: 4 items.');
	await expect(grid(page).getByRole('gridcell')).toHaveCount(21);
	// The item in focus (the third) left the list with the two before it: the one that followed it has the focus, and the
	// address names that one, so a person working by keyboard goes on where they were and passes nothing over.
	await expect(cellOf(page, 'sorting-03')).toHaveAttribute('tabindex', '0');
	await expect(page).toHaveURL(/[?&]at=sorting-03/);
	await openItems(page, 'All');
	await expect(stateFilter(page, 'in_review')).toHaveAccessibleName('In review 6');
});

test('a reviewer accepts many and sends some back with one note, from the grid', async ({
	page,
	context,
}) => {
	await as(context, 'Reviewer');
	await page.goto('/projects/sorting?tab=review&as=grid');
	await expect(grid(page).getByRole('gridcell')).toHaveCount(2);
	await expect(labelsOf(page, 'sorting-review-b')).toHaveText('map');

	await cellOf(page, 'sorting-review-a').click();
	const form = page.getByTestId('grid-send-back');
	// An empty form closes at once on Escape.
	await page.getByTestId('grid-bulk-request_changes').click();
	await page.keyboard.press('Escape');
	await expect(form).toHaveCount(0);
	// A typed note is not lost by Escape: the form asks, and a second Escape goes back to writing.
	await page.getByTestId('grid-bulk-request_changes').click();
	const note = page.getByRole('textbox', { name: 'What should change' });
	await note.fill('Which page is this?');
	await page.keyboard.press('Escape');
	await expect(form.getByTestId('send-back-discard')).toHaveText(/Discard the note you wrote\?/);
	await page.keyboard.press('Escape');
	await expect(form.getByTestId('send-back-discard')).toHaveCount(0);
	await expect(note).toHaveValue('Which page is this?');
	await form.getByRole('button', { name: 'Send back' }).click();
	await expect(grid(page).getByRole('gridcell')).toHaveCount(1);
	await expect(page.getByTestId('grid-notice')).toHaveText('Sent back: 1 item.');

	await cellOf(page, 'sorting-review-b').click();
	await page.getByTestId('grid-bulk-accept').click();
	await expect(page.getByTestId('grid-empty')).toHaveText('Nothing waits for your review.');
	await openItems(page, 'All');
	await expect(stateFilter(page, 'accepted')).toHaveAccessibleName('Accepted 1');
	await expect(stateFilter(page, 'changes_requested')).toHaveAccessibleName('Changes requested 1');
});

test('a label that would replace what another label carries is asked about once, skipped by default, and an undo brings it back whole', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await expect(cellOf(page, 'sorting-20').getByTestId('grid-cell-details')).toBeVisible();
	await expect(cellOf(page, 'sorting-21').getByTestId('grid-cell-suggested')).toHaveText('map?');
	await cellOf(page, 'sorting-19').focus();
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');

	await page.keyboard.press('2');
	// Only the item whose `letter` carries words is asked about: setting `map` where a model proposed it confirms it. The
	// question names what is asked, before anything is labelled.
	await expect(page.getByTestId('grid-ask').getByRole('heading')).toHaveText(
		'Label map: replace what other labels carry?',
	);
	await expect(page.getByTestId('grid-ask-count')).toContainText('1 of 3 items carries');
	// Skipping is the default: the question opens on it, and Enter takes it.
	await expect(page.getByTestId('grid-ask-skip')).toBeFocused();
	const shown = await watchText(page, '[data-testid="grid-ask"]');
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('grid-ask')).toHaveCount(0);
	// While it closes, the question stays the one asked: never an empty one, nor a count of none.
	expect((await shown()).filter((text) => !text.startsWith('Label map: replace'))).toEqual([]);

	await expect(page.getByTestId('grid-notice')).toContainText(
		'Labelled map: 2 changed, 1 not attempted.',
	);
	await expect(labelsOf(page, 'sorting-20')).toHaveText('letter');
	await expect(cellOf(page, 'sorting-20').getByTestId('grid-cell-skipped')).toHaveText(
		'not attempted, kept as it is, with what its label carries',
	);
	// The cell's accessible name says it in the same words.
	await expect(cellOf(page, 'sorting-20')).toHaveAttribute(
		'aria-label',
		/; not attempted, kept as it is, with what its label carries/,
	);
	await expect(labelsOf(page, 'sorting-21')).toHaveText('map');
	await expect(cellOf(page, 'sorting-21').getByTestId('grid-cell-suggested')).toHaveCount(0);

	await cellOf(page, 'sorting-20').click();
	await page.keyboard.press('2');
	// Every item asked about is one that carries more: the question names no rest.
	await expect(page.getByTestId('grid-ask-count')).toContainText(
		'Skipping keeps it as it is, and labels nothing.',
	);
	await page.getByTestId('grid-ask-replace').click();
	await expect(labelsOf(page, 'sorting-20')).toHaveText('map');
	await expect(cellOf(page, 'sorting-20').getByTestId('grid-cell-details')).toHaveCount(0);
	// A key belongs to the question while it is on the page (`@workbench/keys/owner`), so the undo waits for it to go.
	await expect(page.getByTestId('grid-ask')).toHaveCount(0);
	await page.keyboard.press('Control+z');
	await expect(labelsOf(page, 'sorting-20')).toHaveText('letter');
	await expect(cellOf(page, 'sorting-20').getByTestId('grid-cell-details')).toBeVisible();
});

test('the grid keeps and removes an item’s proposals, each one action its undo takes back, and its submit names an item a proposal holds back', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	const proposals = cellOf(page, 'sorting-21').getByTestId('grid-cell-proposals');
	await expect(proposals).toHaveText('1 proposal to keep or remove');
	await cellOf(page, 'sorting-21').focus();
	await expect(page.getByTestId('grid-proposals-count')).toHaveText(
		'The item in focus holds 1 proposal',
	);

	// Alt+A keeps it, claiming the item first: the model's `map` is the person's label now.
	await page.keyboard.press('Alt+a');
	await expect(page.getByTestId('grid-notice')).toHaveText('Kept the proposals: 1 changed.');
	await expect(labelsOf(page, 'sorting-21')).toHaveText('map');
	await expect(proposals).toHaveCount(0);
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 1 of 1 (Kept the proposals): 1 changed.',
	);
	await expect(cellOf(page, 'sorting-21').getByTestId('grid-cell-suggested')).toHaveText('map?');
	await expect(proposals).toHaveText('1 proposal to keep or remove');
	// The claim the keep took is given back with it.
	await expect(cellOf(page, 'sorting-21').getByText('Unassigned', { exact: true })).toBeVisible();

	// Claimed, it is offered for submitting, and the submit names the proposal rather than sending it.
	await cellOf(page, 'sorting-21').click();
	await page.getByTestId('grid-bulk-claim').click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Claimed: 1 item.');
	await cellOf(page, 'sorting-21').click();
	await page.getByTestId('grid-bulk-submit').click();
	await expect(page.getByTestId('grid-refusals')).toContainText(
		'1 proposal on this item is neither kept nor removed: keep or remove it before submitting (1)',
	);
	const events = (await annotatorCalls(page, who)).filter(
		(c) => c.method === 'POST' && c.path === '/tasks/sorting-21/events',
	);
	// The keep's claim, the undo's release, the claim; the submit is not sent.
	expect(events.map((c) => c.status)).toEqual([200, 200, 200]);

	// Removed, it is gone, and the item is submitted.
	await cellOf(page, 'sorting-21').focus();
	await page.keyboard.press('Alt+r');
	await expect(page.getByTestId('grid-notice')).toHaveText('Removed the proposals: 1 changed.');
	await expect(labelsOf(page, 'sorting-21')).toHaveText('no label');
	await cellOf(page, 'sorting-21').click();
	await page.getByTestId('grid-bulk-submit').click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Submitted for review: 1 item.');
});

// ASKING A MODEL FROM THE GRID: each selected item asked through the canvas's own assist door, its answer saved to it as
// proposals through the canvas's save door.

/** Every ask for proposals the page sends, as the browser sent it. */
function assistAsks(page: Page): Request[] {
	const asked: Request[] = [];
	page.on('request', (req) => {
		const path = new URL(req.url()).pathname;
		if (path.startsWith('/api/annotator/api/assist/') && req.method() === 'POST') asked.push(req);
	});
	return asked;
}
const UNITS = {
	'sorting-00': 'letter-001/0',
	'sorting-01': 'letter-001/1',
	'sorting-02': 'letter-002/0',
	'sorting-03': 'map-003/0',
	'sorting-mine': 'map-003/0',
} as const;
/** The name of the grid's ``n``th open item (`sorting-<n>`), on the four pages the mock dataset has in turn. */
const openItemName = (n: number): string =>
	[
		'A letter from the harbour · page 1',
		'A letter from the harbour · page 2',
		'A letter about the harvest · page 1',
		'A map of the harbour · page 1',
	][n % 4] ?? '';
/** A save to ``unit``'s work reaches the annotator and lands, and its answer never reaches the page. */
const loseAnswer = (page: Page, unit: string) =>
	page.route(new RegExp(`/api/annotator/api/annotations/${unit}\\?`), async (route) => {
		if (route.request().method() !== 'POST') return route.fallback();
		await route.fetch();
		await route.abort('connectionreset');
	});
/** Open the grid's models and read them. */
async function openAsk(page: Page): Promise<Locator> {
	await page.getByTestId('grid-assist-open').click();
	return page.getByTestId('grid-assist-panel');
}
const gridModel = (panel: Locator, name: string): Locator =>
	panel.locator(`[data-testid="grid-assist-model"][data-model="${name}"]`);
const faultOn = (page: Page, who: MockIdentity, path: string, kind: Fault) =>
	page.request.post(
		`${EDGE}/api/viewer/__fault?${new URLSearchParams({ sub: who.sub, path, kind })}`,
	);

/** The task events the page fires, by item, in the order sent. */
function taskEvents(page: Page): [string, string][] {
	const fired: [string, string][] = [];
	page.on('request', (req) => {
		const at = /\/tasks\/([^/]+)\/events$/.exec(new URL(req.url()).pathname);
		if (req.method() === 'POST' && at?.[1]) fired.push([at[1], String(req.postDataJSON().event)]);
	});
	return fired;
}

test('a model asked over a selection proposes on each item with its model, version and score, and undo takes each save back and gives back the claim it took on an open item @journey-assist', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	const asked = assistAsks(page);
	const fired = taskEvents(page);
	const inserted: string[] = [];
	page.on('request', (req) => {
		const url = new URL(req.url());
		if (req.method() === 'POST' && url.pathname.startsWith('/api/annotator/api/annotations/'))
			for (const row of (req.postDataJSON()?.inserts ?? []) as { id: string }[])
				inserted.push(row.id);
	});
	// The project's automatic acceptance would have taken sorting-01's proposal but for its ontology: the annotator says
	// why, and the item stays claimed.
	const REFUSED = 'the model’s proposals were not accepted automatically: a letter needs a date';
	await page.route(/\/api\/annotator\/api\/annotations\/.*task=sorting-01/, async (route) => {
		if (route.request().method() !== 'POST') return route.fallback();
		const answer = await route.fetch();
		await route.fulfill({
			response: answer,
			json: { ...(await answer.json()), automatic_refused: REFUSED },
		});
	});
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	// The reader's own claim is asked about too, and stays theirs whatever is undone.
	await cellOf(page, 'sorting-mine').click({ modifiers: ['Control'] });
	const panel = await openAsk(page);
	await expect(panel.getByRole('heading')).toHaveText('Ask a model about 4 items');

	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();

	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveText(
		'Asked Stand-in tagger: 3 answered, 1 stays claimed by you.',
	);
	await expect(cellOf(page, 'sorting-01').getByTestId('grid-cell-stays')).toHaveText(REFUSED);
	// Each proposal saved under the id the annotator issued it with: what makes the row the model's.
	const issued: string[] = [];
	for (const ask of asked) {
		const answer = (await (await ask.response())?.json()) as { proposals: { id: string }[] };
		issued.push(...answer.proposals.map((p) => p.id));
	}
	expect(inserted.toSorted()).toEqual(issued.toSorted());
	const open = ['sorting-00', 'sorting-01', 'sorting-02'] as const;
	const all = [...open, 'sorting-mine'] as const;
	// Each item asked on its own unit, with the item alone: the tagger takes no prompt.
	expect(asked.map((r) => [new URL(r.url()).pathname, r.postDataJSON()]).sort()).toEqual(
		all.map((id) => [
			`/api/annotator/api/assist/${UNITS[id]}`,
			{ model: 'stand-in-tagger', prompt: null, region: null, points: [], task_id: id },
		]),
	);
	for (const id of all) {
		await expect(cellOf(page, id).getByTestId('grid-cell-assisted')).toHaveText(
			'stand-in-tagger stand-in.1 proposed letter 0.60',
		);
		await expect(cellOf(page, id).getByTestId('grid-cell-suggested')).toHaveText('letter?');
		await expect(cellOf(page, id).getByTestId('grid-cell-proposals')).toHaveText(
			'1 proposal to keep or remove',
		);
	}
	// The open items claimed first, then one save each through the canvas's door.
	expect(fired.toSorted()).toEqual(open.map((id) => [id, 'claim']));
	const saves = (await annotatorCalls(page, who)).filter(
		(c) => c.method === 'POST' && c.path.startsWith('/api/annotations/'),
	);
	expect(saves.map((c) => c.status)).toEqual([200, 200, 200, 200]);
	await expect(cellOf(page, 'sorting-00').getByText('Claimed', { exact: true })).toBeVisible();

	// The keyboard is back in the grid. Undo takes the ask back item by item: each holds what it held before it was
	// asked, and an item claimed only to be asked about is given back.
	fired.length = 0;
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 1 of 1 (Asked Stand-in tagger): 4 changed.',
	);
	for (const id of all) {
		await expect(labelsOf(page, id)).toHaveText('no label');
		await expect(cellOf(page, id).getByTestId('grid-cell-suggested')).toHaveCount(0);
		await expect(cellOf(page, id).getByTestId('grid-cell-proposals')).toHaveCount(0);
	}
	for (const id of open)
		await expect(cellOf(page, id).getByText('Unassigned', { exact: true })).toBeVisible();
	await expect(cellOf(page, 'sorting-mine').getByText('Claimed', { exact: true })).toBeVisible();
	expect(fired.toSorted()).toEqual(open.map((id) => [id, 'release']));
	const released = (await annotatorCalls(page, who)).filter(
		(c) => c.method === 'POST' && /^\/tasks\/sorting-0[0-2]\/events$/.test(c.path),
	);
	expect(released.map((c) => c.status)).toEqual([200, 200, 200, 200, 200, 200]);

	// Redone, each open item is claimed again as the ask claimed it, and the proposals are back.
	fired.length = 0;
	await page.keyboard.press('Control+Shift+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Redone step 1 of 1 (Asked Stand-in tagger): 4 changed.',
	);
	for (const id of all)
		await expect(cellOf(page, id).getByTestId('grid-cell-proposals')).toHaveText(
			'1 proposal to keep or remove',
		);
	for (const id of open)
		await expect(cellOf(page, id).getByText('Claimed', { exact: true })).toBeVisible();
	expect(fired.toSorted()).toEqual(open.map((id) => [id, 'claim']));
});

test('asking the same model again replaces its proposals on the item in one save that one undo takes back, and another model’s are kept', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	const item = cellOf(page, 'sorting-21');
	// A model of its own proposed `map` on the item before.
	await expect(item.getByTestId('grid-cell-proposals')).toHaveText('1 proposal to keep or remove');
	await item.focus();
	const ask = async (): Promise<void> => {
		const panel = await openAsk(page);
		await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
		await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 1 answered.');
	};

	await ask();
	await expect(item.getByTestId('grid-cell-proposals')).toHaveText('2 proposals to keep or remove');
	await expect(item.getByTestId('grid-cell-suggested')).toHaveText(['letter?', 'map?']);
	await ask();
	await expect(item.getByTestId('grid-cell-proposals')).toHaveText('2 proposals to keep or remove');
	// Asked again and finding nothing, the model's earlier proposals stay, and the item says so.
	await page.route(/\/api\/annotator\/api\/assist\/(?!models)/, (route) =>
		route.fulfill({
			json: { model: 'stand-in-tagger', version: 'stand-in.1', proposals: [], dropped: [] },
		}),
	);
	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Asked Stand-in tagger: 0 answered, 1 found nothing.',
	);
	await expect(item.getByTestId('grid-cell-unchanged')).toHaveText(
		'found nothing: its earlier proposals stay',
	);
	await expect(item.getByTestId('grid-cell-proposals')).toHaveText('2 proposals to keep or remove');
	await page.unrouteAll({ behavior: 'wait' });

	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 2 of 2 (Asked Stand-in tagger): 1 changed.',
	);
	await expect(item.getByTestId('grid-cell-proposals')).toHaveText('2 proposals to keep or remove');
	await expect(item.getByTestId('grid-cell-suggested')).toHaveText(['letter?', 'map?']);
	// Who proposed each is read from what the item holds: it stands after the undo, and after a reload.
	const proposers = 'vlm vlm.3 proposed map 0.91; stand-in-tagger stand-in.1 proposed letter 0.60';
	await expect(item.getByTestId('grid-cell-assisted')).toHaveText(proposers);
	await page.reload();
	await expect(item.getByTestId('grid-cell-assisted')).toHaveText(proposers);
	await item.focus();
	// Kept, the item holds one `letter` and the other model's `map`.
	await page.keyboard.press('Alt+a');
	await expect(page.getByTestId('grid-notice')).toHaveText('Kept the proposals: 1 changed.');
	await expect(item.getByTestId('grid-cell-labels')).toHaveText('letter map');
});

test('the proposals of a whole selection are kept, taken back and removed in one action each', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 3 answered.');
	const asked = ['sorting-00', 'sorting-01', 'sorting-02'];

	await page.keyboard.press('Alt+a');
	await expect(page.getByTestId('grid-notice')).toHaveText('Kept the proposals: 3 changed.');
	for (const id of asked) {
		await expect(labelsOf(page, id)).toHaveText('letter');
		await expect(cellOf(page, id).getByTestId('grid-cell-proposals')).toHaveCount(0);
	}
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 2 of 2 (Kept the proposals): 3 changed.',
	);
	for (const id of asked)
		await expect(cellOf(page, id).getByTestId('grid-cell-suggested')).toHaveText('letter?');
	await page.keyboard.press('Alt+r');
	await expect(page.getByTestId('grid-notice')).toHaveText('Removed the proposals: 3 changed.');
	for (const id of asked) {
		await expect(labelsOf(page, id)).toHaveText('no label');
		await expect(cellOf(page, id).getByTestId('grid-cell-proposals')).toHaveCount(0);
	}
});

test('an undo keeps the claim it took on an item that had been sent back, and says why', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const fired = taskEvents(page);
	await page.goto('/projects/batch?tab=label&size=50');
	await cellOf(page, 'batch-sent-back').click();
	await cellOf(page, 'batch-00').click({ modifiers: ['Control'] });
	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 2 answered.');
	expect(fired.toSorted()).toEqual([
		['batch-00', 'claim'],
		['batch-sent-back', 'claim'],
	]);

	fired.length = 0;
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveText(
		'Undone step 1 of 1 (Asked Stand-in tagger): 1 changed, 1 stays claimed by you.',
	);
	await expect(page.getByTestId('grid-stays').getByRole('listitem')).toHaveText([
		'it stays claimed by you: it had been sent back, and releasing it would not send it back again (1): A letter about the harvest · page 1',
	]);
	const sentBack = cellOf(page, 'batch-sent-back');
	await expect(sentBack.getByText('Claimed', { exact: true })).toBeVisible();
	await expect(sentBack.getByTestId('grid-cell-proposals')).toHaveCount(0);
	await expect(cellOf(page, 'batch-00').getByText('Unassigned', { exact: true })).toBeVisible();
	expect(fired).toEqual([['batch-00', 'release']]);
});

test('a release refused after an undo is said on the item, which stays claimed by you', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/tasks\/[^/]+\/events/,
		'the test refuses the release',
	);
	await as(context, 'Annotator');
	await page.route(/\/api\/annotator\/tasks\/sorting-00\/events$/, (route) =>
		route.request().postDataJSON().event === 'release'
			? route.fulfill({ status: 409, json: { detail: 'the claim could not be released now' } })
			: route.fallback(),
	);
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 1 answered.');

	await page.keyboard.press('Control+z');

	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveText(
		'Undone step 1 of 1 (Asked Stand-in tagger): 0 changed, 1 stays claimed by you.',
	);
	await expect(page.getByTestId('grid-stays').getByRole('listitem')).toHaveText([
		'it stays claimed by you (the claim could not be released now) (1): A letter from the harbour · page 1',
	]);
	const item = cellOf(page, 'sorting-00');
	await expect(item.getByTestId('grid-cell-stays')).toHaveText(
		'it stays claimed by you (the claim could not be released now)',
	);
	await expect(item.getByText('Claimed', { exact: true })).toBeVisible();
	await expect(item.getByTestId('grid-cell-proposals')).toHaveCount(0);
});

test('an undo after the person released the item and claimed it again leaves their claim alone', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const fired = taskEvents(page);
	await page.goto('/projects/sorting?tab=label');
	const item = cellOf(page, 'sorting-00');
	await item.focus();
	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 1 answered.');
	await item.click();
	await page.getByTestId('grid-bulk-release').click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Released: 1 item.');
	await item.click();
	await page.getByTestId('grid-bulk-claim').click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Claimed: 1 item.');

	fired.length = 0;
	await item.focus();
	await page.keyboard.press('Control+z');

	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 1 of 1 (Asked Stand-in tagger): 1 changed.',
	);
	await expect(item.getByTestId('grid-cell-proposals')).toHaveCount(0);
	await expect(item.getByText('Claimed', { exact: true })).toBeVisible();
	expect(fired).toEqual([]);
});

/** Have ``who`` let go of their claim of ``task`` and take it again away from the grid (`reclaimElsewhere`). */
const reclaimElsewhere = (page: Page, who: MockIdentity, task: string) =>
	page.request.post(`${EDGE}/api/viewer/__reclaim?${new URLSearchParams({ sub: who.sub, task })}`);

test('an undo leaves alone a claim the person let go and took again away from the grid', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	const fired = taskEvents(page);
	await page.goto('/projects/sorting?tab=label');
	const item = cellOf(page, 'sorting-00');
	await item.focus();
	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 1 answered.');
	// In another tab, say: the claim the ask took is let go, and the item claimed again.
	expect((await reclaimElsewhere(page, who, 'sorting-00')).status()).toBe(200);

	fired.length = 0;
	await page.keyboard.press('Control+z');

	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 1 of 1 (Asked Stand-in tagger): 1 changed.',
	);
	await expect(item.getByTestId('grid-cell-proposals')).toHaveCount(0);
	await expect(item.getByText('Claimed', { exact: true })).toBeVisible();
	expect(fired).toEqual([]);
});

/** Move ``task`` on away from the grid, its listing not read again (`moveElsewhere`). */
const moveElsewhere = (page: Page, who: MockIdentity, task: string, to: Elsewhere) =>
	page.request.post(`${EDGE}/api/viewer/__move?${new URLSearchParams({ sub: who.sub, task, to })}`);
/** Change ``task``'s work away from the grid, its listing not read again (`changeWorkElsewhere`). */
const changeWorkElsewhere = (page: Page, who: MockIdentity, task: string, change: WorkElsewhere) =>
	page.request.post(
		`${EDGE}/api/viewer/__work?${new URLSearchParams({ sub: who.sub, task, change })}`,
	);
/** Tell the page of no change in ``project``: its live stream is held unanswered until the function this answers is
 *  called, which a test does once it has read what it asserts, since the suite's teardown waits for a held route. */
async function untold(page: Page, project: string): Promise<() => Promise<void>> {
	const held: Route[] = [];
	await page.route(`**/api/annotator/projects/${project}/live`, (route) => {
		held.push(route);
	});
	return async () => {
		await Promise.all(held.map((route) => route.fallback()));
	};
}
/** Every save to ``unit``'s work answered as one built on a revision the work has moved from. */
const refuseSaves = (page: Page, unit: string) =>
	page.route(new RegExp(`/api/annotator/api/annotations/${unit}\\?`), (route) =>
		route.request().method() === 'POST'
			? route.fulfill({ status: 409, json: { detail: 'annotations changed on the server' } })
			: route.fallback(),
	);

test('whether a claim the grid took goes back is decided by the claim’s own answer, never by the listing read before', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/api\/annotations\//,
		'the test changes the items meanwhile, so the labels are refused',
	);
	const who = await as(context, 'Annotator');
	const fired = taskEvents(page);

	// Read as open, it was claimed, submitted and sent back elsewhere: its claim stays, and says why.
	await page.goto('/projects/sorting?tab=label');
	await expect(cellOf(page, 'sorting-00').getByText('Unassigned', { exact: true })).toBeVisible();
	expect((await moveElsewhere(page, who, 'sorting-00', 'changes_requested')).status()).toBe(200);
	await refuseSaves(page, UNITS['sorting-00']);
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('1');
	await expect(page.getByTestId('grid-refusals').getByRole('listitem')).toHaveText([
		'not labelled: annotations changed on the server; it stays claimed by you: it had been sent back, and releasing it would not send it back again (1): A letter from the harbour · page 1',
	]);
	await expect(cellOf(page, 'sorting-00').getByText('Claimed', { exact: true })).toBeVisible();
	expect(fired).toEqual([['sorting-00', 'claim']]);
	await page.unrouteAll({ behavior: 'wait' });

	// Read as sent back, it was claimed and let go elsewhere: open now, its claim goes back, and nothing says otherwise.
	fired.length = 0;
	await page.goto('/projects/batch?tab=label&size=50');
	await expect(cellOf(page, 'batch-sent-back').getByText('Changes requested')).toBeVisible();
	expect((await moveElsewhere(page, who, 'batch-sent-back', 'unassigned')).status()).toBe(200);
	await refuseSaves(page, 'letter-002/0');
	await cellOf(page, 'batch-sent-back').focus();
	await page.keyboard.press('1');
	await expect(page.getByTestId('grid-refusals').getByRole('listitem')).toHaveText([
		'not labelled, and released again: annotations changed on the server (1): A letter about the harvest · page 1',
	]);
	expect(fired).toEqual([
		['batch-sent-back', 'claim'],
		['batch-sent-back', 'release'],
	]);
	await page.unrouteAll({ behavior: 'wait' });
});

test('a label or a keep that finds what it asked already so gives back the claim it took for it', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/api\/annotations\//,
		'the test has the items already as asked, which the annotator answers 409',
	);
	const who = await as(context, 'Annotator');
	const fired = taskEvents(page);
	// Told of its own claims, the grid would read its list again at a moment of its own.
	const tell = await untold(page, 'sorting');
	await page.goto('/projects/sorting?tab=label');
	await expect(cellOf(page, 'sorting-00').getByText('Unassigned', { exact: true })).toBeVisible();
	await expect(cellOf(page, 'sorting-21').getByTestId('grid-cell-proposals')).toBeVisible();
	// Elsewhere, the item is labelled `letter`; the grid has not read it again.
	expect((await changeWorkElsewhere(page, who, 'sorting-00', 'tag-letter')).status()).toBe(200);

	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('1');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Labelled letter: 0 changed, 1 already so.',
	);
	await expect(cellOf(page, 'sorting-00').getByText('Unassigned', { exact: true })).toBeVisible();
	// Elsewhere, the other model's proposal is removed; the grid has not read it again.
	expect((await changeWorkElsewhere(page, who, 'sorting-21', 'remove-proposals')).status()).toBe(
		200,
	);
	await cellOf(page, 'sorting-21').focus();
	await page.keyboard.press('Alt+a');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Kept the proposals: 0 changed, 1 already so.',
	);
	await expect(cellOf(page, 'sorting-21').getByText('Unassigned', { exact: true })).toBeVisible();
	expect(fired).toEqual([
		['sorting-00', 'claim'],
		['sorting-00', 'release'],
		['sorting-21', 'claim'],
		['sorting-21', 'release'],
	]);
	await tell();
});

test('a redo that claims again and whose undo is then refused gives the claim back, and says so', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/api\/annotations\/[^?]+\/revert/,
		'the test refuses the undo',
	);
	await as(context, 'Annotator');
	const fired = taskEvents(page);
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 1 answered.');
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 1 of 1 (Asked Stand-in tagger): 1 changed.',
	);
	// In another tab, the item is labelled and let go: its work has moved on from what the undo wrote.
	const other = await context.newPage();
	await other.goto('/projects/sorting?tab=label');
	const there = other.locator('[data-testid="grid-cell"][data-task="sorting-00"]');
	await there.focus();
	await other.keyboard.press('1');
	await expect(there.getByTestId('grid-cell-labels')).toHaveText('letter');
	await there.click();
	await other.getByTestId('grid-bulk-release').click();
	await expect(other.getByTestId('grid-notice')).toHaveText('Released: 1 item.');
	await other.close();

	fired.length = 0;
	await page.bringToFront();
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Control+Shift+z');

	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveText(
		'Redone step 1 of 1 (Asked Stand-in tagger): 0 changed, 1 refused.',
	);
	await expect(page.getByTestId('grid-refusals').getByRole('listitem')).toHaveText([
		'not redone, and released again: annotations changed on the server (loaded v2, now v3) (1): A letter from the harbour · page 1',
	]);
	expect(fired).toEqual([
		['sorting-00', 'claim'],
		['sorting-00', 'release'],
	]);
});

test('an item asked twice is undone one ask after another back to as it was, its claim given back with the first, and redone the same way', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const fired = taskEvents(page);
	await page.goto('/projects/sorting?tab=label');
	const item = cellOf(page, 'sorting-00');
	await item.focus();
	const ask = async (): Promise<void> => {
		const panel = await openAsk(page);
		await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
		await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 1 answered.');
	};
	await ask();
	await ask();
	await expect(item.getByTestId('grid-cell-proposals')).toHaveText('1 proposal to keep or remove');
	expect(fired).toEqual([['sorting-00', 'claim']]);

	fired.length = 0;
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 2 of 2 (Asked Stand-in tagger): 1 changed.',
	);
	await expect(item.getByTestId('grid-cell-proposals')).toHaveText('1 proposal to keep or remove');
	await expect(item.getByText('Claimed', { exact: true })).toBeVisible();
	expect(fired).toEqual([]);
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 1 of 2 (Asked Stand-in tagger): 1 changed.',
	);
	await expect(item.getByTestId('grid-cell-proposals')).toHaveCount(0);
	await expect(labelsOf(page, 'sorting-00')).toHaveText('no label');
	await expect(item.getByText('Unassigned', { exact: true })).toBeVisible();
	expect(fired).toEqual([['sorting-00', 'release']]);

	fired.length = 0;
	await page.keyboard.press('Control+Shift+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Redone step 1 of 2 (Asked Stand-in tagger): 1 changed.',
	);
	await expect(item.getByText('Claimed', { exact: true })).toBeVisible();
	await page.keyboard.press('Control+Shift+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Redone step 2 of 2 (Asked Stand-in tagger): 1 changed.',
	);
	await expect(item.getByTestId('grid-cell-proposals')).toHaveText('1 proposal to keep or remove');
	expect(fired).toEqual([['sorting-00', 'claim']]);
});

test('labels written twice over a selection are undone twice and redone twice, each step on every item', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	const items = ['sorting-00', 'sorting-01', 'sorting-02'];
	const labelled = async (text: string): Promise<void> => {
		for (const id of items) await expect(labelsOf(page, id)).toHaveText(text);
	};
	const notice = page.getByTestId('grid-notice');
	// Both directions are named where the keys are said.
	await expect(page.getByTestId('grid-keys-help')).toContainText(
		'Ctrl Shift Z or Ctrl Y: Redo. Ctrl Z: Undo.',
	);

	await page.keyboard.press('1');
	await expect(notice).toHaveText('Labelled letter: 3 changed.');
	await page.keyboard.press('2');
	await expect(notice).toHaveText('Labelled map: 3 changed.');
	await labelled('map');

	await page.keyboard.press('Control+z');
	await expect(notice).toHaveText('Undone step 2 of 2 (Labelled map): 3 changed.');
	await labelled('letter');
	await page.keyboard.press('Control+z');
	await expect(notice).toHaveText('Undone step 1 of 2 (Labelled letter): 3 changed.');
	await labelled('no label');
	await page.keyboard.press('Control+Shift+z');
	await expect(notice).toHaveText('Redone step 1 of 2 (Labelled letter): 3 changed.');
	await labelled('letter');
	await page.keyboard.press('Control+Shift+z');
	await expect(notice).toHaveText('Redone step 2 of 2 (Labelled map): 3 changed.');
	await labelled('map');
});

test('an undo refused because someone else changed the item is said on it, and the steps after it stay undone and redone', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/api\/annotations\/[^?]+\/revert/,
		'the test changes the item meanwhile, so the undo is refused',
	);
	const who = await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('1');
	await expect(labelsOf(page, 'sorting-00')).toHaveText('letter');
	await expect(cellOf(page, 'sorting-01')).toBeFocused();
	await page.keyboard.press('2');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('map');
	// Elsewhere, sorting-00's work changes after the label.
	expect((await changeWorkElsewhere(page, who, 'sorting-00', 'tag-letter')).status()).toBe(200);
	const notice = page.getByTestId('grid-notice');

	await page.keyboard.press('Control+z');
	await expect(notice).toHaveText('Undone step 2 of 2 (Labelled map): 1 changed.');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('no label');
	await page.keyboard.press('Control+z');
	await expect(notice.locator('[data-tone]')).toHaveText(
		'Undone step 1 of 2 (Labelled letter): 0 changed, 1 refused.',
	);
	await expect(page.getByTestId('grid-refusals').getByRole('listitem')).toHaveText([
		'not undone: annotations changed on the server (loaded v1, now v2) (1): A letter from the harbour · page 1',
	]);
	await expect(cellOf(page, 'sorting-00').getByTestId('grid-cell-refused')).toHaveText(
		'⚠ refused, not undone: annotations changed on the server (loaded v1, now v2)',
	);
	await page.keyboard.press('Control+Shift+z');
	await expect(notice).toHaveText('Redone step 1 of 1 (Labelled map): 1 changed.');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('map');
});

test('a save waits on no read past Stop or past leaving the page: the claim goes back and nothing is written', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const fired = taskEvents(page);
	const saves: string[] = [];
	page.on('request', (req) => {
		const url = new URL(req.url());
		if (req.method() === 'POST' && url.pathname.startsWith('/api/annotator/api/annotations/'))
			saves.push(url.searchParams.get('task') ?? '');
	});
	// The read of sorting-21's rows (it holds a model's proposal) is held until the test lets it go.
	const holdRead = async (): Promise<Route[]> => {
		const held: Route[] = [];
		await page.route(/\/api\/annotator\/api\/annotations\/[^?]+\?.*task=sorting-21/, (route) =>
			route.request().method() === 'GET' ? held.push(route) : route.fallback(),
		);
		return held;
	};

	// Stopped while the read is out.
	let held = await holdRead();
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-20').click();
	await cellOf(page, 'sorting-21').click({ modifiers: ['Control'] });
	let panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect.poll(() => held.length).toBe(1);
	await page.getByTestId('grid-stop').click();
	await expect(page.getByTestId('grid-skipped').getByRole('listitem')).toHaveText([
		'Not attempted, stopped while it was asked, and released again (1): A letter from the harbour · page 2',
	]);
	await Promise.all(held.map((r) => r.continue().catch(() => {})));
	expect(saves).toEqual(['sorting-20']);
	expect(fired.filter(([id]) => id === 'sorting-21')).toEqual([
		['sorting-21', 'claim'],
		['sorting-21', 'release'],
	]);
	await page.unrouteAll({ behavior: 'ignoreErrors' });

	// The page left while the read is out.
	fired.length = 0;
	held = await holdRead();
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-21').focus();
	panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect.poll(() => held.length).toBe(1);
	await openItems(page, 'All');
	await expect(grid(page)).toHaveCount(0);
	await Promise.all(held.map((r) => r.continue().catch(() => {})));
	await expect
		.poll(() => fired)
		.toEqual([
			['sorting-21', 'claim'],
			['sorting-21', 'release'],
		]);
	expect(saves).toEqual(['sorting-20']);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a model that takes words asks every selected item with the one prompt, and one that needs a box or clicks is not offered', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const asked = assistAsks(page);
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	const panel = await openAsk(page);
	// The segmenter takes only a box or clicks, drawn on one item: the canvas's.
	await expect(gridModel(panel, 'stand-in-detector')).toBeVisible();
	await expect(gridModel(panel, 'stand-in-tagger')).toBeVisible();
	await expect(gridModel(panel, 'stand-in-segmenter')).toHaveCount(0);
	const find = gridModel(panel, 'stand-in-detector').getByRole('button', { name: 'Find' });
	await expect(find).toBeDisabled();

	// Enter in the words asks, with the first model that takes them.
	await panel.getByTestId('grid-assist-prompt').fill('a seal');
	await expect(panel.getByTestId('grid-assist-enter')).toHaveText(
		'Enter finds it with Stand-in detector',
	);
	await panel.getByTestId('grid-assist-prompt').press('Enter');

	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in detector: 2 answered.');
	expect(asked.map((r) => r.postDataJSON().prompt)).toEqual(['a seal', 'a seal']);
	expect(asked.map((r) => r.postDataJSON().region)).toEqual([null, null]);
	await expect(cellOf(page, 'sorting-01').getByTestId('grid-cell-assisted')).toHaveText(
		'stand-in-detector stand-in.1 proposed letter (bbox) 0.70',
	);
	await expect(cellOf(page, 'sorting-01').getByTestId('grid-cell-proposals')).toHaveText(
		'1 proposal to keep or remove',
	);

	// A proposal with no class is told as an unclassed tag, with what keeping it leaves to do.
	await page.route(/\/api\/annotator\/api\/assist\/(?!models)/, (route) =>
		route.fulfill({
			json: {
				model: 'stand-in-tagger',
				version: 'stand-in.1',
				proposals: [
					{
						id: 'issued-tag',
						shape_type: 'tag',
						x: 0,
						y: 0,
						width: 0,
						height: 0,
						polygon: [],
						label: '',
						text: '',
						score: 0.6,
					},
				],
				dropped: [],
			},
		}),
	);
	const again = await openAsk(page);
	await gridModel(again, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 2 answered.');
	await expect(cellOf(page, 'sorting-01').getByTestId('grid-cell-assisted')).toHaveText(
		'stand-in-tagger stand-in.1 proposed a tag with no class yet 0.60 (keeping it leaves a class to pick before submitting)',
	);
	await page.unrouteAll({ behavior: 'wait' });
});

test('a slow, busy or failing model is named on each item it failed for, the answered item keeps its proposal, and the rest are released', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(502, /\/api\/annotator\/api\/assist\//, 'the test’s model fails');
	consoleGuard.allowRefusal(503, /\/api\/annotator\/api\/assist\//, 'the test’s model is busy');
	consoleGuard.allowRefusal(504, /\/api\/annotator\/api\/assist\//, 'the test’s model is slow');
	const who = await as(context, 'Annotator');
	await faultOn(page, who, '/api/assist/letter-001/1', 'slow');
	await faultOn(page, who, '/api/assist/letter-002/0', 'busy');
	await faultOn(page, who, '/api/assist/map-003/0', 'fail');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
	const panel = await openAsk(page);

	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();

	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveText(
		'Asked Stand-in tagger: 1 answered, 3 refused.',
	);
	// Grouped by what failed; each item's cell keeps the endpoint's own words.
	await expect(page.getByTestId('grid-refusals').getByRole('listitem')).toHaveText([
		'not answered, and released again: the model did not answer in time (1): A letter from the harbour · page 2',
		'not answered, and released again: the model endpoint was busy (1): A letter about the harvest · page 1',
		'not answered, and released again: the model endpoint failed (1): A map of the harbour · page 1',
	]);
	await expect(cellOf(page, 'sorting-01').getByTestId('grid-cell-refused')).toHaveText(
		'⚠ refused, not answered, and released again: the model endpoint did not answer within 30 s',
	);
	await expect(cellOf(page, 'sorting-02').getByTestId('grid-cell-refused')).toHaveText(
		'⚠ refused, not answered, and released again: the model endpoint is busy or unavailable for now',
	);
	await expect(cellOf(page, 'sorting-03').getByTestId('grid-cell-refused')).toHaveText(
		'⚠ refused, not answered, and released again: the model endpoint failed (500)',
	);
	await expect(cellOf(page, 'sorting-00').getByTestId('grid-cell-assisted')).toHaveText(
		'stand-in-tagger stand-in.1 proposed letter 0.60',
	);
	await expect(cellOf(page, 'sorting-00').getByTestId('grid-cell-proposals')).toBeVisible();
	for (const id of ['sorting-01', 'sorting-02', 'sorting-03']) {
		await expect(cellOf(page, id).getByText('Unassigned', { exact: true })).toBeVisible();
		await expect(cellOf(page, id).getByTestId('grid-cell-proposals')).toHaveCount(0);
	}
});

test('Stop ends an ask with what is in flight given up and what is still waiting not asked', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// The model holds every ask: the run waits on the first few.
	const held: Route[] = [];
	await page.route(/\/api\/annotator\/api\/assist\/(?!models)/, (route) => {
		held.push(route);
	});
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Control+a');
	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect(page.getByTestId('grid-progress')).toHaveText(
		'Asking Stand-in tagger: 0 of 25… Stop',
	);
	await expect.poll(() => held.length).toBe(4);

	await page.getByTestId('grid-stop').click();

	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveText(
		'Asked Stand-in tagger: stopped at 0 of 25; 0 answered, 25 not attempted.',
	);
	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveAttribute(
		'data-tone',
		'stopped',
	);
	await expect(page.getByTestId('grid-skipped').getByRole('listitem')).toHaveText([
		`Not attempted, stopped before it was started (21): ${[4, 5, 6, 7, 8].map(openItemName).join(', ')} and 16 more`,
		`Not attempted, stopped while it was asked, and released again (4): ${[0, 1, 2, 3].map(openItemName).join(', ')}`,
	]);
	expect(held.length).toBe(4);
	await expect(cellOf(page, 'sorting-00').getByText('Unassigned', { exact: true })).toBeVisible();
	// No answer landed: no item says the model proposed anything (another model's earlier proposal stays said).
	await expect(
		grid(page).getByTestId('grid-cell-assisted').filter({ hasText: 'stand-in-tagger' }),
	).toHaveCount(0);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('an item taken meanwhile, or whose work moved since it was read, is refused and named, never overwritten @journey-bulk', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/(api\/annotations\/|tasks\/[^/]+\/events)/,
		'the test takes an item meanwhile and moves another’s work',
	);
	await as(context, 'Annotator');
	const asked = assistAsks(page);
	// As for an ask that races the change.
	const tell = await untold(page, 'sorting');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').click();
	await cellOf(page, 'sorting-01').click({ modifiers: ['Control'] });
	await cellOf(page, 'sorting-mine').click({ modifiers: ['Control'] });
	await expect(grid(page).locator('[aria-selected="true"]')).toHaveCount(3);
	// In another tab (the mock keeps one world per person), the item held by the reader is labelled, and an item nobody
	// held is claimed.
	const other = await context.newPage();
	await other.goto('/projects/sorting?tab=label');
	const there = (id: string) => other.locator(`[data-testid="grid-cell"][data-task="${id}"]`);
	await there('sorting-mine').focus();
	await other.keyboard.press('1');
	await expect(there('sorting-mine').getByTestId('grid-cell-labels')).toHaveText('letter');
	await there('sorting-01').click();
	await other.getByTestId('grid-bulk-claim').click();
	await expect(other.getByTestId('grid-notice')).toHaveText('Claimed: 1 item.');

	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();

	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveText(
		'Asked Stand-in tagger: 1 answered, 2 refused.',
	);
	await expect(page.getByTestId('grid-refusals').getByRole('listitem')).toHaveText([
		'not claimed: illegal task transition: claimed --claim--> (1): A letter from the harbour · page 2',
		'annotations changed on the server (loaded v0, now v1) (1): A map of the harbour · page 1',
	]);
	await expect(cellOf(page, 'sorting-mine').getByTestId('grid-cell-refused')).toBeVisible();
	// Neither is overwritten: the item taken meanwhile was never asked, and the moved one keeps what it holds.
	expect(asked.map((r) => r.postDataJSON().task_id).sort()).toEqual(['sorting-00', 'sorting-mine']);
	await expect(labelsOf(page, 'sorting-mine')).toHaveText('letter');
	await expect(cellOf(page, 'sorting-mine').getByTestId('grid-cell-proposals')).toHaveCount(0);
	await expect(cellOf(page, 'sorting-00').getByTestId('grid-cell-assisted')).toHaveText(
		'stand-in-tagger stand-in.1 proposed letter 0.60',
	);
	await tell();
});

test('leaving the page while a model is asked gives up the asks in flight and claims nothing more', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	const held: Route[] = [];
	await page.route(/\/api\/annotator\/api\/assist\/(?!models)/, (route) => {
		held.push(route);
	});
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Control+a');
	const panel = await openAsk(page);
	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();
	await expect.poll(() => held.length).toBe(4);
	const events: string[] = [];
	const answered: string[] = [];
	const isEvent = (req: Request): boolean =>
		req.method() === 'POST' && /\/tasks\/[^/]+\/events$/.test(new URL(req.url()).pathname);
	page.on('request', (req) => {
		if (isEvent(req)) events.push(String(req.postDataJSON().event));
	});
	page.on('response', (res) => {
		if (isEvent(res.request())) answered.push(res.url());
	});

	await openItems(page, 'All');
	await expect(grid(page)).toHaveCount(0);

	// The four asks in flight give their claims back; no item waiting is claimed, asked or released. Nothing marks the
	// end of work that must not happen, so the page is given a moment in which it would have.
	await expect.poll(() => events).toEqual(['release', 'release', 'release', 'release']);
	await expect.poll(() => answered.length).toBe(4);
	// Every worker of the run reads the stop before it starts an item, and the stop came before these releases, so once
	// they are answered no item is left to be claimed or asked.
	expect(events).toEqual(['release', 'release', 'release', 'release']);
	expect(held.length).toBe(4);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('an endpoint unavailable for an item, and an answer its classes cannot hold whole or in part, are named on each item, and what fits is kept', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/api\/assist\//,
		'the test’s endpoint is unavailable for an item',
	);
	const who = await as(context, 'Annotator');
	// The tagger answers sorting-00 a polygon beside its tag and sorting-01 a polygon alone: the items take tags and boxes.
	await faultOn(page, who, '/api/assist/letter-001/0', 'mixed');
	await faultOn(page, who, '/api/assist/letter-001/1', 'polygon');
	await faultOn(page, who, '/api/assist/letter-002/0', 'no-endpoint');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	for (let i = 0; i < 2; i++) await page.keyboard.press('Shift+ArrowRight');
	const panel = await openAsk(page);

	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();

	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveText(
		'Asked Stand-in tagger: 1 answered, 1 in part, 2 refused.',
	);
	await expect(page.getByTestId('grid-refusals').getByRole('listitem')).toHaveText([
		"nothing it proposed fits, and released again: a shape this item's classes do not take (1): A letter from the harbour · page 2",
		'not answered, and released again: the model endpoint is unavailable (1): A letter about the harvest · page 1',
	]);
	await expect(page.getByTestId('grid-left-out').getByRole('listitem')).toHaveText([
		"Left out of an answer, a shape this item's classes do not take (1): A letter from the harbour · page 1",
	]);
	await expect(cellOf(page, 'sorting-00').getByTestId('grid-cell-assisted')).toHaveText(
		'stand-in-tagger stand-in.1 proposed letter 0.60',
	);
	await expect(cellOf(page, 'sorting-00').getByTestId('grid-cell-left-out')).toHaveText(
		"left out 1 polygon proposal: this item's classes take bbox, tag",
	);
	await expect(cellOf(page, 'sorting-00').getByTestId('grid-cell-proposals')).toHaveText(
		'1 proposal to keep or remove',
	);
	await expect(cellOf(page, 'sorting-01').getByTestId('grid-cell-refused')).toHaveText(
		"⚠ refused, nothing it proposed fits, and released again: 1 polygon proposal: this item's classes take bbox, tag",
	);
	await expect(cellOf(page, 'sorting-02').getByTestId('grid-cell-refused')).toHaveText(
		'⚠ refused, not answered, and released again: assist is unavailable: this deployment names no model endpoint',
	);
	for (const id of ['sorting-01', 'sorting-02'])
		await expect(cellOf(page, id).getByText('Unassigned', { exact: true })).toBeVisible();
});

test('a save whose answer was lost after it landed is reported as saved, keeps its claim, and is undone', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_CONNECTION_RESET',
		/\/api\/annotator\/api\/annotations\//,
		'the test drops the save’s answer after it landed',
	);
	await as(context, 'Annotator');
	// sorting-01's save reaches the annotator and lands, and its answer never reaches the page.
	await loseAnswer(page, UNITS['sorting-01']);
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	const panel = await openAsk(page);

	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();

	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 2 answered.');
	const landed = cellOf(page, 'sorting-01');
	await expect(landed.getByTestId('grid-cell-assisted')).toHaveText(
		'stand-in-tagger stand-in.1 proposed letter 0.60',
	);
	await expect(landed.getByTestId('grid-cell-refused')).toHaveCount(0);
	await expect(landed.getByText('Claimed', { exact: true })).toBeVisible();

	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 1 of 1 (Asked Stand-in tagger): 2 changed.',
	);
	await expect(landed.getByTestId('grid-cell-proposals')).toHaveCount(0);
	await expect(landed.getByTestId('grid-cell-suggested')).toHaveCount(0);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a lost save another save landed on top of is reported saved, and an undo leaves that item as it now is', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_CONNECTION_RESET',
		/\/api\/annotator\/api\/annotations\//,
		'the test drops the save’s answer after it landed',
	);
	const who = await as(context, 'Annotator');
	// sorting-01's save lands, another save lands on top of it, and its answer never reaches the page.
	await faultOn(page, who, '/api/annotations/letter-001/1', 'moved-after');
	await loseAnswer(page, UNITS['sorting-01']);
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	const panel = await openAsk(page);

	await gridModel(panel, 'stand-in-tagger').getByRole('button', { name: 'Ask' }).click();

	await expect(page.getByTestId('grid-notice')).toHaveText('Asked Stand-in tagger: 2 answered.');
	const landed = cellOf(page, 'sorting-01');
	await expect(landed.getByTestId('grid-cell-refused')).toHaveCount(0);

	// The undo takes back sorting-00's save alone: naming sorting-01's latest revision would take back the other save.
	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 1 of 1 (Asked Stand-in tagger): 1 changed.',
	);
	await expect(landed.getByTestId('grid-cell-proposals')).toHaveText(
		'1 proposal to keep or remove',
	);
	await expect(cellOf(page, 'sorting-00').getByTestId('grid-cell-proposals')).toHaveCount(0);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a model that only judges labels is never offered to ask from the grid', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	const panel = await openAsk(page);

	await expect(gridModel(panel, 'stand-in-tagger')).toBeVisible();
	await expect(gridModel(panel, 'stand-in-judge')).toHaveCount(0);
});

test('a model no selected item’s classes can hold is said not to fit and cannot be asked', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	// The endpoint serves an outliner too, which answers polygons alone: the items take tags and boxes.
	await page.route(/\/api\/annotator\/api\/assist\/models/, async (route) => {
		const listed = await route.fetch();
		const body = (await listed.json()) as { models: Record<string, unknown>[] };
		body.models.push({
			name: 'stand-in-outliner',
			version: 'stand-in.1',
			title: 'Stand-in outliner',
			reads: ['image'],
			prompts: [],
			returns: ['polygon'],
			assesses: [],
			compatible: null,
		});
		await route.fulfill({ response: listed, json: body });
	});
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	const panel = await openAsk(page);

	const outliner = gridModel(panel, 'stand-in-outliner');
	await expect(outliner.getByTestId('grid-assist-incompatible')).toHaveText('Does not fit');
	await expect(outliner.getByRole('button', { name: 'Ask' })).toBeDisabled();
	const tagger = gridModel(panel, 'stand-in-tagger');
	await expect(tagger.getByTestId('grid-assist-incompatible')).toHaveCount(0);
	await expect(tagger.getByRole('button', { name: 'Ask' })).toBeEnabled();
});

test('a long run says how far it is and stops when asked, the items in flight finished and the rest untouched', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	for (const id of ['sorting-00', 'sorting-01', 'sorting-02', 'sorting-03'])
		await page.request.post(
			`${EDGE}/api/viewer/__fault?sub=${encodeURIComponent(who.sub)}&path=/tasks/${id}/events&kind=slow`,
		);
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Control+a');

	await page.keyboard.press('1');
	// The model's `map` proposal on one item is asked about first; it is kept.
	await expect(page.getByTestId('grid-ask-count')).toContainText('1 of 25 items carries');
	await expect(page.getByTestId('grid-ask-skip')).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('grid-progress')).toContainText('Labelling letter: 0 of 25');
	await page.getByTestId('grid-stop').click();

	// Only the four in flight when Stop was pressed finish, which is where it is said to have stopped, and a stop is no
	// failure.
	await expect(page.getByTestId('grid-notice')).toContainText(
		'Labelled letter: stopped at 4 of 25; 4 changed, 21 not attempted.',
		{ timeout: 10_000 },
	);
	// The keys are the grid's again: the focus came back to it from the Stop button, so Escape clears the selection.
	await expect(cellOf(page, 'sorting-00')).toBeFocused();
	await page.keyboard.press('Escape');
	await expect(grid(page).locator('[aria-selected="true"]')).toHaveCount(0);
	await expect(page.getByTestId('grid-notice').locator('[data-tone]')).toHaveAttribute(
		'data-tone',
		'stopped',
	);
	await expect(page.getByTestId('grid-skipped')).toContainText(
		'Not attempted, stopped before it was started (21)',
	);
	await expect(labelsOf(page, 'sorting-03')).toHaveText('letter');
	await expect(labelsOf(page, 'sorting-04')).toHaveText('no label');
	await expect(cellOf(page, 'sorting-04').getByText('Unassigned', { exact: true })).toBeVisible();
});

test('the keys stay the grid’s when an item leaves it: labelled out of a filter, the last one too, submitted, and back from its canvas', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		403,
		/\/revert\?/,
		'the test undoes its label on an item it submitted, which the annotator refuses',
	);
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('2');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('map');

	await page.goto('/projects/sorting?tab=label&label=map');
	// The two, and one a model proposed `map` for.
	await expect(grid(page).getByRole('gridcell')).toHaveCount(3);
	await cellOf(page, 'sorting-21').focus();
	await page.keyboard.press('Alt+r');
	await expect(cellOf(page, 'sorting-21')).toHaveCount(0);
	await expect(cellOf(page, 'sorting-01')).toBeFocused();
	await page.keyboard.press('1');
	await expect(cellOf(page, 'sorting-01')).toHaveCount(0);
	await expect(cellOf(page, 'sorting-00')).toBeFocused();
	await page.keyboard.press('1');
	await expect(page.getByTestId('grid-empty')).toHaveText(
		'No item open to your labeling has the label map.',
	);
	await page.keyboard.press('Control+z');
	await expect(cellOf(page, 'sorting-00')).toBeFocused();

	await page.keyboard.press('Enter');
	await expect(page.getByTestId('task-panel')).toBeVisible();
	await page.goBack();
	await expect(cellOf(page, 'sorting-00')).toBeFocused();

	// One submitted is listed no more, and an undo refused on it names it still.
	await page.keyboard.press('Alt+1');
	await expect(labelsOf(page, 'sorting-00')).toHaveText(/letter/);
	await cellOf(page, 'sorting-00').click();
	await page.getByTestId('grid-bulk-submit').click();
	await expect(cellOf(page, 'sorting-00')).toHaveCount(0);
	await expect(page.getByRole('group', { name: 'Items to label' })).toBeFocused();
	await page.getByTestId('grid-undo').click();
	await expect(page.getByTestId('grid-refusals')).toContainText(
		'A letter from the harbour · page 1',
	);

	// Of several, Back comes to the one that was opened, whichever the page was loaded at; released, its bar goes and
	// the keys are still the grid's; and gone to by the pointer, the grid come back to takes no focus.
	await page.goto('/projects/sorting?tab=label&at=sorting-07');
	await cellOf(page, 'sorting-07').focus();
	await page.keyboard.press('ArrowLeft');
	await expect(cellOf(page, 'sorting-06')).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(page.getByTestId('task-panel')).toBeVisible();
	await page.goBack();
	await expect(cellOf(page, 'sorting-06')).toBeFocused();
	await expect(page).toHaveURL(/[?&]at=sorting-06/);
	await page.keyboard.press('Space');
	await page.getByTestId('grid-bulk-claim').press('Enter');
	await expect(page.getByTestId('grid-notice')).toHaveText('Claimed: 1 item.');
	await expect(cellOf(page, 'sorting-06')).toBeFocused();
	await page.getByRole('link', { name: 'Settings', exact: true }).click();
	await expect(page).toHaveURL(/tab=settings/);
	await page.goBack();
	await expect(cellOf(page, 'sorting-06')).toHaveAttribute('tabindex', '0');
	await expect(cellOf(page, 'sorting-06')).not.toBeFocused();
});

test('one key lists the items most like the one in focus, nearest first, of those open to the reader, and a dataset with no embeddings says so', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();

	await page.keyboard.press('f');

	// From the first page of the harbour letter (`letter-001/0`), its second page is nearest, then the harvest letter,
	// then the map; none of the item's own page, and not the one another annotator holds.
	await expect(page).toHaveURL(/[?&]like=sorting-00/);
	await expect(page.getByTestId('grid-similar')).toContainText(
		'Items most like A letter from the harbour · page 1, nearest first: found in pages.embedding (stand-in-embedder)',
	);
	const listed = grid(page).getByRole('gridcell');
	await expect(listed).toHaveCount(19);
	await expect(listed.first()).toHaveAttribute('data-task', 'sorting-01');
	await expect(listed.nth(6)).toHaveAttribute('data-task', 'sorting-02');
	await expect(listed.last()).toHaveAttribute('data-task', 'sorting-mine');
	// The item asked about is not among them: the keys go on with the first that is. A digit labels it, as in every pass.
	await expect(listed.first()).toBeFocused();
	await page.keyboard.press('2');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('map');
	await page.getByTestId('grid-similar-all').click();
	await expect(grid(page).getByRole('gridcell')).toHaveCount(25);
	await expect(grid(page).locator('[tabindex="0"]')).toBeFocused();

	// The maps dataset declares no embeddings: the button finds nothing, says why and only that, and no request failed.
	await page.goto('/projects/unscored?tab=label');
	await page.getByTestId('grid-find-similar').click();
	await expect(page.getByTestId('grid-similar')).toHaveText(
		/^No item can be found like .*: lake~acme\$maps declares no embeddings \(no vector binding of its search, no sampling\.embeddings\), so no item of it can be found like another\.\s*All items$/,
	);
	await expect(page.getByTestId('grid-empty')).toHaveCount(0);
	await expect(page.getByTestId('grid-count')).toHaveCount(0);
});

test('a page’s text is corrected in its cell through the item’s own save, typed keys staying in the field, and Ctrl+Z puts the text back through the server', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-00').focus();

	await page.keyboard.press('F2');
	const field = page.getByRole('textbox', {
		name: 'The text of A letter from the harbour · page 1',
	});
	await expect(field).toHaveValue('The ships came into the harbour at dawn.');
	await expect(field).toBeFocused();
	// A digit, an `f`, Delete and Ctrl+A are the field's: no label, no find-similar, no selection of the grid.
	await page.keyboard.press('Control+a');
	await page.keyboard.type('1 fine ship came in at dawn.');
	await page.keyboard.press('Delete');
	// An Enter that confirms an input method's candidate is the composition's, not a save: the text may not be in yet.
	await field.dispatchEvent('keydown', {
		key: 'Enter',
		isComposing: true,
		bubbles: true,
		cancelable: true,
	});
	await field.dispatchEvent('keydown', {
		key: 'Enter',
		keyCode: 229,
		bubbles: true,
		cancelable: true,
	});
	await expect(page.getByTestId('grid-notice')).not.toContainText('Saved the text');
	await expect(field).toBeFocused();
	await page.keyboard.press('Enter');

	await expect(page.getByTestId('grid-notice')).toHaveText('Saved the text: 1 changed.');
	await expect(cellOf(page, 'sorting-00')).toBeFocused();
	await expect(labelsOf(page, 'sorting-00')).toHaveText('no label');
	await expect(page).not.toHaveURL(/like=/);
	const saves = (await annotatorCalls(page, who)).filter(
		(c) => c.method === 'POST' && c.path === '/api/annotations/letter-001/0',
	);
	expect(saves.map((c) => c.status)).toEqual([200]);
	await page.keyboard.press('F2');
	await expect(field).toHaveValue('1 fine ship came in at dawn.');
	await page.keyboard.press('Escape');

	await page.keyboard.press('Control+z');
	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 1 of 1 (Saved the text): 1 changed.',
	);
	await page.keyboard.press('F2');
	await expect(field).toHaveValue('The ships came into the harbour at dawn.');
});

test('a text edited where the item’s work moved since its field opened is refused, never overwritten, and the typed text stays', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		409,
		/\/api\/annotator\/api\/annotations\//,
		'the test moves the item’s work in another tab',
	);
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-mine').focus();
	await page.keyboard.press('F2');
	const field = page.getByRole('textbox', { name: 'The text of A map of the harbour · page 1' });
	await expect(field).toHaveValue('Soundings along the harbour mouth.');
	// In another tab (the mock keeps one world per person), the item is labelled meanwhile.
	const other = await context.newPage();
	await other.goto('/projects/sorting?tab=label');
	const there = other.locator('[data-testid="grid-cell"][data-task="sorting-mine"]');
	await there.focus();
	await other.keyboard.press('1');
	await expect(there.getByTestId('grid-cell-labels')).toHaveText('letter');

	await field.fill('Soundings at the mouth.');
	await field.press('Enter');

	await expect(page.getByTestId('grid-text-refused')).toContainText(
		'not saved: annotations changed on the server (loaded v0, now v1)',
	);
	await expect(field).toHaveValue('Soundings at the mouth.');
	await page.getByRole('button', { name: 'Cancel' }).click();
	await page.keyboard.press('F2');
	await expect(field).toHaveValue('Soundings along the harbour mouth.');
});

test('a letter’s own text is corrected in its cell, and its cell reads the corrected text', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/notes?tab=label&as=grid');
	await cellOf(page, 'notes-t1').focus();

	await page.keyboard.press('F2');
	const field = page.getByRole('textbox', { name: /^The text of / });
	await expect(field).toHaveValue('The ships came into the harbour at dawn.');
	await field.fill('The ships came in at dawn.');
	await field.press('Enter');

	await expect(page.getByTestId('grid-notice')).toHaveText('Saved the text: 1 changed.');
	await expect(cellOf(page, 'notes-t1').getByTestId('grid-excerpt')).toHaveText(
		'The ships came in at dawn.',
	);
	// Read again, the cell says what its work holds, as the field opens on it, not its dataset row's text.
	await page.reload();
	await expect(cellOf(page, 'notes-t1').getByTestId('grid-excerpt')).toHaveText(
		'The ships came in at dawn.',
	);
});

test('an item the grid claimed only to label is released again when its label is refused', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		503,
		/\/api\/annotator\/api\/annotations\//,
		'the test fails the label with a 503',
	);
	const who = await as(context, 'Annotator');
	await page.request.post(
		`${EDGE}/api/viewer/__fault?sub=${encodeURIComponent(who.sub)}&path=/api/annotations/letter-002/0&kind=fail`,
	);
	await page.goto('/projects/sorting?tab=label');
	await cellOf(page, 'sorting-01').focus();
	await page.keyboard.press('Shift+ArrowRight');

	await page.keyboard.press('1');

	await expect(page.getByTestId('grid-refusals')).toHaveText(
		'not labelled, and released again: the annotator could not read the task’s work (1): A letter about the harvest · page 1',
	);
	await expect(labelsOf(page, 'sorting-01')).toHaveText('letter');
	await expect(cellOf(page, 'sorting-02').getByText('Unassigned', { exact: true })).toBeVisible();
	await expect(cellOf(page, 'sorting-01').getByText('Claimed', { exact: true })).toBeVisible();
});

test('a label or an undo whose answer was lost is judged by what the item now holds, not refused', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		'ERR_CONNECTION_RESET',
		/\/api\/annotator\/api\/annotations\//,
		'the test drops the answers of a label and an undo',
	);
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	// The write reaches the annotator and lands; its answer never reaches the page.
	const lose = (path: RegExp) =>
		page.route(path, async (route) => {
			if (route.request().method() !== 'POST') return route.fallback();
			await route.fetch();
			return route.abort('connectionreset');
		});
	await lose(/\/api\/annotations\/[^?]+\/0\?/);
	await cellOf(page, 'sorting-00').focus();

	await page.keyboard.press('1');

	// Its own tag is there: this save landed, and is reported done, its claim kept with it.
	await expect(page.getByTestId('grid-notice')).toHaveText('Labelled letter: 1 changed.');
	await expect(labelsOf(page, 'sorting-00')).toHaveText('letter');
	await expect(cellOf(page, 'sorting-00').getByText('Claimed', { exact: true })).toBeVisible();
	await page.unrouteAll({ behavior: 'wait' });
	await cellOf(page, 'sorting-01').focus();
	await page.keyboard.press('1');
	await expect(labelsOf(page, 'sorting-01')).toHaveText('letter');
	await lose(/\/revert\?/);

	await page.keyboard.press('Control+z');

	await expect(page.getByTestId('grid-notice')).toHaveText(
		'Undone step 2 of 2 (Labelled letter): 1 changed.',
	);
	await expect(labelsOf(page, 'sorting-01')).toHaveText('no label');
});

test('select all matching keeps the keyboard in the grid, so the next digit labels every item that matches', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/batch?tab=label&size=25');
	await cellOf(page, 'batch-00').focus();
	await page.keyboard.press('Control+a');

	await page.getByTestId('grid-select-all-matching').click();

	await expect(page.getByTestId('grid-bulk-bar')).toContainText('31 selected');
	await expect(cellOf(page, 'batch-00')).toBeFocused();
	await page.keyboard.press('1');
	await expect(page.getByTestId('grid-notice')).toHaveText('Labelled letter: 31 changed.', {
		timeout: 15_000,
	});
});

test('a reviewer’s note is read on the sent-back item’s grid cell, by whom, whole on the cell in focus', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/batch?tab=label&size=50');
	const onCell = cellOf(page, 'batch-sent-back').getByTestId('grid-cell-note');
	await expect(onCell).toContainText('Alma Alpha: Check the class');
	// Bounded on the cell, whole on the cell in focus.
	expect(await onCell.evaluate((el) => el.scrollHeight > el.clientHeight + 1)).toBe(true);
	await cellOf(page, 'batch-sent-back').focus();
	expect(await onCell.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
});

for (const [width, height, theme, mode] of [
	[1440, 900, 'ink', 'dark'],
	[1440, 900, 'paper', 'light'],
] as const)
	test(`with every optional column shown, the items table fits its card at ${width}×${height} in ${theme} ${mode}: every row action in reach and no cell covered`, async ({
		page,
		context,
	}) => {
		await as(context, 'Manager');
		// The person's look, as the account menu keeps it (`#lib/appearance-options.ts`).
		await page.addInitScript(
			([theme, mode]) =>
				localStorage.setItem(
					'workbench-appearance',
					JSON.stringify({ v: 2, theme, mode, accent: null }),
				),
			[theme, mode] as const,
		);
		// Everything a project's rows can add: sampling on and a model's suggestion (the Sampling and Suggested
		// columns), items from two datasets and of two media kinds (said under each item's name), and a long review note.
		await page.route(/\/api\/annotator\/projects\/letters(\?.*)?$/, async (route) => {
			const response = await route.fetch();
			const detail = (await response.json()) as { project: Record<string, unknown> };
			await route.fulfill({
				response,
				json: { ...detail, project: { ...detail.project, sampling: 'mix' } },
			});
		});
		const second = 'lake~acme$maps';
		await page.route(/\/api\/annotator\/projects\/letters\/tasks/, async (route) => {
			const response = await route.fetch();
			const body = (await response.json()) as {
				details?: {
					source: { where?: string };
					media: { kind: string };
					prediction: unknown[];
					reviewed_by?: string | null;
					review_action?: string | null;
					review_notes?: unknown[];
					sent_at?: string;
				}[];
				datasets?: string[];
			};
			body.details?.forEach((t, i) => {
				if (i % 2) t.source.where = second;
				t.media.kind = i % 2 ? 'audio' : 'image';
				t.prediction = [{ id: `p${i}`, shape_type: 'tag', label: 'letter', source: 'model' }];
				// A reviewer's long note, which the Reviewed cell cuts to a line.
				t.reviewed_by = 'user:reviewer-x';
				t.review_action = 'request_changes';
				t.sent_at = '2026-11-19T09:00:00Z';
				t.review_notes = [
					{
						by: 'user:reviewer-x',
						at: '2026-11-20T09:00:00Z',
						action: 'request_changes',
						message:
							'The second box cuts off the signature, and the date in the margin is read as part of the body text.',
					},
				];
			});
			if (body.datasets) body.datasets = [...body.datasets, second].sort();
			await route.fulfill({ response, json: body });
		});
		await page.setViewportSize({ width, height });
		await letters(page);
		await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
		const table = page.locator('[data-slot="table-container"]');
		for (const column of ['Suggested', 'Sampling', 'Sent'])
			await expect(table.getByRole('columnheader', { name: column })).toBeVisible();
		await expect(row(page, 'letter-001/1').getByTestId('item-dataset')).toHaveText('maps');
		await expect(row(page, 'letter-001/1').getByTestId('item-media')).toHaveText('audio');

		// Read once the page has settled (a page transition covers it while it runs): the table no wider than its card,
		// the page no wider than the window, every row's actions within the window and the topmost thing at their
		// centre, and every row's Sent cell left of its actions cell, its text the topmost thing where it is drawn.
		await expect
			.poll(() =>
				table.evaluate((box) => {
					const heads = [...box.querySelectorAll('thead th')].map(
						(th) => th.textContent?.trim() ?? '',
					);
					const sent = heads.findIndex((h) => h.startsWith('Sent'));
					const top = (el: Element) => {
						const r = el.getBoundingClientRect();
						const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
						return !!hit && el.contains(hit);
					};
					const rows = [...box.querySelectorAll('tbody tr')];
					return {
						fits: box.scrollWidth <= box.clientWidth,
						page: document.documentElement.scrollWidth <= window.innerWidth,
						// Each row brought into view down the page, never sideways, before what is on top is read.
						actions: rows.every((tr) =>
							[...(tr.lastElementChild?.querySelectorAll('a, button') ?? [])].every((el) => {
								tr.scrollIntoView({ block: 'center', inline: 'nearest' });
								const r = el.getBoundingClientRect();
								return r.left >= 0 && r.right <= window.innerWidth && top(el);
							}),
						),
						sent: rows.every((tr) => {
							tr.scrollIntoView({ block: 'center', inline: 'nearest' });
							const cell = tr.children[sent];
							const actions = tr.lastElementChild;
							if (!cell || !actions) return false;
							const text = [...cell.querySelectorAll('*'), cell].find((n) =>
								[...n.childNodes].some((c) => c.nodeType === 3 && c.textContent?.trim()),
							);
							return (
								cell.getBoundingClientRect().right <= actions.getBoundingClientRect().left + 1 &&
								(!text || top(text))
							);
						}),
					};
				}),
			)
			.toEqual({ fits: true, page: true, actions: true, sent: true });
	});

test('a long title is cut in the items table and the label grid, never the place in its document', async ({
	page,
	context,
}) => {
	await as(context, 'Manager');
	const long =
		'A letter from the harbour, written over three winters by the harbour master to his sister inland, about the ships';
	// The viewer's rows of the harbour letter, their title made long: the caption keeps its own words for the page.
	await page.route(/\/api\/atlas\/chunks\/by-key/, async (route) => {
		const response = await route.fetch();
		const [found] = tablesOf(new Uint8Array(await response.body()));
		if (!found) return route.fulfill({ response });
		const rows = rowsOf(found).map((r) =>
			r.title === 'A letter from the harbour'
				? { ...r, caption: String(r.caption ?? '').replace(String(r.title), long), title: long }
				: r,
		);
		await route.fulfill({
			response,
			body: Buffer.from(answerBytes(likeTable(found, rows))),
			contentType: 'application/vnd.apache.arrow.stream',
		});
	});
	const whole = (el: HTMLElement) =>
		el.getBoundingClientRect().width > 0 && el.scrollWidth <= el.clientWidth;
	const cut = (el: HTMLElement) =>
		el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth;

	await letters(page);
	const tablePlace = row(page, 'letter-001/1').getByTestId('item-place');
	await expect(tablePlace).toHaveText('page 2');
	expect(await tablePlace.evaluate(whole)).toBe(true);
	expect(await row(page, 'letter-001/1').getByTestId('item-title').evaluate(cut)).toBe(true);

	await openItems(page, 'To label');
	const cell = page
		.getByTestId('grid-cell')
		.filter({ has: page.getByTitle(/^A letter from the harbour, written.* · page 2/) });
	const gridPlace = cell.getByTestId('grid-cell-place');
	await expect(gridPlace).toHaveText('page 2');
	expect(await gridPlace.evaluate(whole)).toBe(true);
	expect(await gridPlace.locator('xpath=preceding-sibling::span').evaluate(cut)).toBe(true);
});

test('a grid cell’s focus ring is drawn on all four sides, at the row’s first column and its last', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/sorting?tab=label');
	const first = cellOf(page, 'sorting-00');
	await first.focus();

	// The ring is drawn outside the cell; the row it sits in clips what it paints past its own box.
	const room = async (): Promise<boolean[]> =>
		page.evaluate(() => {
			const el = document.activeElement as HTMLElement;
			const ring = parseFloat(
				getComputedStyle(el)
					.getPropertyValue('--tw-ring-shadow')
					.match(/(\d+(\.\d+)?)px/)?.[1] ?? '0',
			);
			const box = el.getBoundingClientRect();
			const row = (el.parentElement as HTMLElement).getBoundingClientRect();
			return [
				ring > 0,
				box.top - row.top >= ring,
				row.bottom - box.bottom >= ring,
				box.left - row.left >= ring,
				row.right - box.right >= ring,
			];
		});
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('ArrowLeft');
	const atFirst = await room();
	await page.keyboard.press('End');
	await expect(first).not.toBeFocused();
	const atLast = await room();

	expect([atFirst, atLast]).toEqual([Array(5).fill(true), Array(5).fill(true)]);
});

test('the app’s navigation and the grid’s pager are two landmarks of their own names', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/batch?tab=label&size=25');
	await expect(grid(page)).toBeVisible();

	await expect(page.getByRole('navigation', { name: 'Pages', exact: true })).toHaveCount(1);
	await expect(page.getByRole('navigation', { name: 'Pages of items' })).toHaveCount(1);
});

/** A service's own refusal of the session: a 401 that challenges the credential. This is the one a viewer read answers
 *  when the person's session to the lakehouse must be renewed (`token_exchange.SESSION_TO_RENEW`: no unexpired token of
 *  theirs to pass on, or the exchange of it refused), and the door's own carries the same challenge. */
// SAMPLING (ADR 0034): `triage` samples the least sure by the stand-in tagger; the letters dataset's score column scores
// four of its five open items (doubts 0.83, 0.62, 0.47, 0.21) and the tagger, asked about the fifth, answers 0.4.
// `blended` and `fresh` sample the least alike in the letters dataset's embeddings, against one labelled item and none;
// `unscored` mixes the two over the maps dataset, which declares neither (`e2e/mock-projects.ts`).
const samplingAsks = async (page: Page, who: MockIdentity): Promise<Call[]> =>
	(await annotatorCalls(page, who)).filter(
		(c) => c.method === 'POST' && c.path.startsWith('/api/sampling/'),
	);
const gridOrder = (page: Page) =>
	grid(page)
		.getByRole('gridcell')
		.evaluateAll((cells) => cells.map((c) => c.getAttribute('data-task')));

test('with least sure on, To label and All list the items doubted most first, each saying why, and plain order restores item order', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await page.goto('/projects/triage?tab=label');

	// The visit's round read the score column, asked the model about the one item it does not score, and read the list
	// again in the strategy's order.
	await expect(page.getByTestId('grid-sampling-line')).toHaveText(
		'Least sure by stand-in-tagger: 5 scored, 0 not yet.',
	);
	expect((await samplingAsks(page, who)).map((c) => [c.path, c.status])).toEqual([
		['/api/sampling/letter-004/0', 200],
	]);
	await expect
		.poll(() => gridOrder(page))
		.toEqual(['triage-01', 'triage-03', 'triage-02', 'triage-04', 'triage-00']);
	await expect(cellOf(page, 'triage-01').getByTestId('sampling-reason')).toHaveText(
		'Least sure · doubt 0.83',
	);
	await expect(cellOf(page, 'triage-01').getByTestId('sampling-chosen')).toHaveText(
		'Chosen by sampling: least sure (0.83)',
	);
	await expect(cellOf(page, 'triage-04').getByTestId('sampling-reason')).toHaveText(
		'Least sure · doubt 0.40',
	);
	// The detail is the chip's accessible name, and its tooltip.
	const chip = cellOf(page, 'triage-03').getByTestId('sampling-reason');
	await expect(chip).toHaveAccessibleName(
		/^Least sure · doubt 0\.62\. Doubt 0\.62: stand-in-tagger pages\.confidence at version 3, asked by /,
	);
	await chip.hover();
	await expect(page.getByTestId('sampling-detail')).toContainText(
		'Doubt 0.62: stand-in-tagger pages.confidence at version 3',
	);
	await expect(page.getByTestId('grid-sampling-more')).toHaveCount(0);

	await page.getByRole('radio', { name: 'Plain order' }).click();

	await expect(page).toHaveURL(/queue=plain/);
	await expect
		.poll(() => gridOrder(page))
		.toEqual(['triage-00', 'triage-01', 'triage-02', 'triage-03', 'triage-04']);
	await expect(cellOf(page, 'triage-00').getByTestId('sampling-reason')).toHaveText(
		'Least sure · doubt 0.21',
	);
	// A visit scores once: switching the order asked no model again.
	expect(await samplingAsks(page, who)).toHaveLength(1);

	// All serves the same order when its address names no sort.
	await page.goto('/projects/triage?tab=items');
	await expect(page.getByRole('row').nth(1).locator('[title^="letter-001/1 ·"]')).toHaveCount(1);
	await expect(page.getByRole('row').nth(1).getByTestId('sampling-reason')).toHaveText(
		'Least sure · doubt 0.83',
	);
});

test('a project with no model endpoint and no embeddings has no sampling, and says why', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Annotator');
	await faultOn(page, who, '/api/assist/models', 'no-endpoint');
	await page.goto('/projects/unscored?tab=label');

	await expect(page.getByTestId('grid-sampling-line')).toHaveText(
		'Sampling cannot order this list: this deployment names no model endpoint, and no item is measured against the labelled items yet',
	);
	await expect(page.getByTestId('grid-sampling-note')).toHaveText([
		'lake~acme$maps declares no embeddings, so diversity is unavailable for its items',
		'this deployment names no model endpoint, so 2 items of lake~acme$maps with no score by stand-in-tagger in their dataset stay unscored',
	]);
	await expect(page.getByTestId('grid-sampling-unasked')).toHaveText(
		'No model can be asked about the 2 items their dataset does not score.',
	);
	await expect(grid(page).getByTestId('sampling-reason')).toHaveText(
		Array(2).fill('Not scored yet'),
	);
	// Nothing a further round could reach: no Score more, and no model asked.
	await expect(page.getByTestId('grid-sampling-more')).toHaveCount(0);
	expect(await samplingAsks(page, who)).toEqual([]);
});

test('with least alike on, the items least like the labelled ones come first with their distance, are measured again on asking, and a project with nothing labelled says so', async ({
	page,
	context,
}) => {
	await as(context, 'Annotator');
	await page.goto('/projects/blended?tab=label');

	await expect(page.getByTestId('grid-sampling-line')).toHaveText(
		'Least alike: 3 measured, 0 not yet.',
	);
	await expect.poll(() => gridOrder(page)).toEqual(['blended-03', 'blended-02', 'blended-01']);
	await expect(grid(page).getByTestId('sampling-reason')).toHaveText([
		'Least alike · 2.00',
		'Least alike · 1.00',
		'Least alike · 0.20',
	]);
	await expect(cellOf(page, 'blended-02').getByTestId('sampling-reason')).toHaveAccessibleName(
		/from the nearest of 1 labelled item, by pages\.embedding \(stand-in-embedder\)/,
	);
	const measured = page.waitForRequest((req) =>
		req.url().endsWith('/projects/blended/sampling/reads'),
	);

	await page.getByTestId('grid-sampling-measure').click();

	expect(((await measured).postDataJSON() as { task_ids: string[] }).task_ids).toEqual([
		'blended-03',
		'blended-02',
		'blended-01',
	]);

	await page.goto('/projects/fresh?tab=label');
	await expect(page.getByTestId('grid-sampling-line')).toHaveText(
		'Sampling cannot order this list: no item is measured against the labelled items yet',
	);
	await expect(page.getByTestId('grid-sampling-note')).toHaveText(
		'no item of lake~acme$letters is labelled yet, so there is nothing to measure its items against',
	);
	await expect(page.getByTestId('grid-sampling-more')).toHaveCount(0);
});

test('a manager chooses the sampling strategy and a model that proposes, and both are saved', async ({
	page,
	context,
}) => {
	const who = await as(context, 'Manager');
	await page.goto('/projects/letters?tab=settings');
	const strategy = page.getByLabel('Sampling', { exact: true });
	const model = page.getByLabel('Sampling model', { exact: true });
	await strategy.click();
	await page.getByRole('option', { name: 'Least sure', exact: true }).click();
	await expect(page.getByTestId('settings-sampling-said')).toHaveText(
		'The items the sampling model is least sure about come first.',
	);
	// The models that propose, and no judge alone.
	await model.click();
	await expect(page.getByRole('option')).toHaveText([
		'No model',
		'Stand-in detector (stand-in-detector)',
		'Stand-in segmenter (stand-in-segmenter)',
		'Stand-in tagger (stand-in-tagger)',
		'Stand-in that never answers (stand-in-slow)',
		'Stand-in that fails (stand-in-failing)',
	]);
	await page.getByRole('option', { name: 'Stand-in tagger (stand-in-tagger)' }).click();
	const patched = page.waitForRequest(
		(req) => req.method() === 'PATCH' && req.url().endsWith('/api/annotator/projects/letters'),
	);

	await page.getByTestId('settings-save').click();

	expect((await patched).postDataJSON()).toEqual({
		sampling: 'least_sure',
		sampling_model: 'stand-in-tagger',
	});
	await expect(outcome(page)).toContainText('The settings are saved.');

	// With no model endpoint, what least sure can still order is said beside it.
	await faultOn(page, who, '/api/assist/models', 'no-endpoint');
	await page.reload();
	await expect(page.getByTestId('settings-sampling-reason')).toHaveText(
		'Assist is unavailable: this deployment names no model endpoint, so least sure orders only the items their dataset scores.',
	);
});

const CHALLENGE = {
	'www-authenticate':
		'Bearer, DPoP error="invalid_token", error_description="the session must be renewed", algs="ES256"',
};

test('only a service’s own refusal of the session asks to sign in again, and a later answer from that door takes the prompt away', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		401,
		/\/api\/viewer\/api\//,
		'the test has services refuse the session',
	);
	consoleGuard.allowRefusal(403, /\/api\/viewer\/api\//, 'the test has services refuse the reader');
	await as(context, 'Annotator');
	let answer: 'as-is' | 'forbidden' | 'relayed' | 'challenged' = 'forbidden';
	await page.route('**/api/viewer/api/**', (route) => {
		if (answer === 'as-is') return route.fallback();
		if (answer === 'forbidden')
			return route.fulfill({ status: 403, json: { detail: 'not yours' } });
		// A lakehouse refusing the person's read, relayed: a 401 with no challenge of the viewer's own.
		if (answer === 'relayed')
			return route.fulfill({
				status: 401,
				json: { detail: 'the catalog did not accept the credential' },
			});
		return route.fulfill({
			status: 401,
			json: { detail: 'Invalid or expired token' },
			headers: CHALLENGE,
		});
	});
	// The page's clock is the spec's to move past a read's freshness, rather than waiting it out.
	await page.clock.install();
	await page.goto('/projects/sorting?tab=label');
	await expect(grid(page)).toBeVisible();
	answer = 'relayed';
	await openItems(page, 'All');
	await expect(page.getByRole('row').nth(1)).toBeVisible();
	await openItems(page, 'To label');
	await expect(grid(page)).toBeVisible();
	await expect(page.getByTestId('session-prompt')).toHaveCount(0);

	answer = 'challenged';
	await page.reload();
	await expect(page.getByTestId('session-prompt')).toContainText('refused by the viewer');
	answer = 'as-is';
	// A read settled within a second is reused (`reads.svelte.ts`, FRESH_MS); past it, coming back to the tab reads again.
	await page.clock.fastForward(1100);
	await openItems(page, 'All');
	await expect(page.getByRole('row').nth(1)).toBeVisible();
	await openItems(page, 'To label');

	await expect(page.getByTestId('session-prompt')).toHaveCount(0);
});

test('an issuer that restarted with a new key asks once to sign in again on the first refused read, keeps the page behind the prompt, and the page read with the new key is let in by a service that could not read the key yet, with no second prompt', async ({
	consoleGuard,
	page,
	context,
}) => {
	consoleGuard.allowRefusal(
		401,
		/\/api\/annotator\/projects\//,
		'the test restarts the issuer with a new key',
	);
	consoleGuard.allowRefusal(
		503,
		/\/api\/viewer\/api\//,
		'the test’s viewer has not read the new key yet',
	);
	const who = await as(context, 'Annotator');
	const sub = encodeURIComponent(who.sub);
	const address = '/projects/sorting?tab=label&at=sorting-03#work';
	await page.goto(address);
	await expect(cellOf(page, 'sorting-03')).toHaveAttribute('tabindex', '0');
	const heading = page.getByRole('heading', { level: 1 });
	const title = await heading.textContent();
	const before = (await callsOf(page, who)).length;

	// The issuer restarts with a new key and none of its old ones; the annotator's refresher reads it at once, the
	// viewer's not yet, so the viewer still takes the session's token. Refresh reads the page again whatever it read a
	// moment ago (`refresh`, never `touch`, in `reads.svelte.ts`). The annotator's first read of it asks the issuer once
	// more: the second read without the key retires it there, so that read and every one of the page's reads that joined
	// or followed it is refused, and none is told to come back.
	await page.request.post(`${EDGE}/oidc/__rotate?sub=${sub}&kid=after-restart`);
	await page.request.post(`${EDGE}/api/viewer/__reread?sub=${sub}&service=annotator`);
	await page.getByRole('button', { name: 'Refresh' }).click();
	const prompt = page.getByTestId('session-prompt');
	await expect(prompt).toContainText('refused by the annotator');
	await expect(page.getByRole('alert').filter({ hasText: 'Sign in again' })).toHaveCount(1);
	// The prompt came on the first refused read: the annotator asked its issuer once and told nothing to come back, so
	// no read was sent again before it.
	const sinceRotation = (await callsOf(page, who))
		.slice(before)
		.filter((call) => call.service === 'annotator');
	const annotatorKeys = (
		(await (await page.request.get(`${EDGE}/api/viewer/__keysets?sub=${sub}`)).json()) as Record<
			string,
			{ forced: number }
		>
	).annotator;
	expect([
		sinceRotation.some((call) => call.status === 401),
		sinceRotation.filter((call) => call.status === 503),
		annotatorKeys?.forced,
	]).toEqual([true, [], 1]);
	// Behind the prompt the page keeps what it showed: the project's name and its grid, not an error.
	await expect(heading).toHaveText(title ?? '');
	await expect(cellOf(page, 'sorting-03')).toBeVisible();
	const asked = page.url();
	expect(new URL(asked).hash).toBe('#work');
	// The issuer is still coming up: the viewer's forced read of the new key fails once.
	await page.request.post(`${EDGE}/oidc/__keys-fail?sub=${sub}&times=1`);
	const issuer = page.waitForRequest((req) => new URL(req.url()).pathname === '/oidc/auth');
	await prompt.getByRole('button', { name: 'Sign in again' }).click();
	await issuer;

	await expect(grid(page)).toBeVisible();
	await expect(page.getByTestId('grid-cell').first()).toBeVisible();
	expect(page.url()).toBe(asked);
	// The page's parallel reads (its atlas and its descriptor), signed by the new key, met the viewer together: one
	// forced read of the issuer, which failed, so each was told to come back (503) rather than refused; each was sent
	// again and let in once the viewer had read the key, and nothing asked the person to sign in once more. The one
	// refusal the restart owes is the annotator's, of the key the issuer no longer publishes.
	const settled = async (): Promise<[number | undefined, boolean, string[], Call[]]> => {
		const keySets = (await (
			await page.request.get(`${EDGE}/api/viewer/__keysets?sub=${sub}`)
		).json()) as Record<string, { forced: number; waited: number; unavailable: number }>;
		const calls = await callsOf(page, who);
		const comeBack = calls.filter((call) => call.status === 503);
		const unanswered = comeBack
			.filter(
				(told) =>
					!calls
						.slice(calls.indexOf(told))
						.some(
							(later) =>
								later.status === 200 && later.service === told.service && later.path === told.path,
						),
			)
			.map((told) => `${told.service} ${told.path}`);
		const otherRefusals = calls.filter(
			(call) =>
				call.status === 401 &&
				!(call.service === 'annotator' && call.refused?.endsWith(`(${FIRST_KEY})`)),
		);
		return [
			keySets.viewer?.forced,
			(keySets.viewer?.waited ?? 0) > 1 && comeBack.length > 1,
			unanswered,
			otherRefusals,
		];
	};
	await expect.poll(settled, { timeout: 15_000 }).toEqual([1, true, [], []]);
	await expect(page.getByTestId('session-prompt')).toHaveCount(0);
});

for (const trigger of ['a request', 'the tab coming back'] as const)
	test(`a session past its expiry that was not renewed asks to sign in again, on ${trigger}`, async ({
		consoleGuard,
		page,
		context,
	}) => {
		consoleGuard.allowRefusal(
			400,
			/\/oidc\/token/,
			'the test lets the session expire, so its renewal is refused',
		);
		consoleGuard.allowRefusal(
			401,
			/\/api\//,
			'the same: each read the page makes on the expired session is refused, whichever lands first',
		);
		await as(context, 'Annotator');
		await page.clock.install();
		await page.clock.resume();
		// The tab's return is read on a page that reads nothing again on its own when the tab comes back.
		await page.goto(trigger === 'a request' ? '/projects/sorting?tab=label' : '/datasets');
		await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
		await expect(page.getByTestId('session-prompt')).toHaveCount(0);

		// The project is read before the session ends, or the page would have no screens to go to.
		if (trigger === 'a request')
			await expect(page.getByRole('list', { name: 'Screens' })).toBeVisible();

		// A tab the browser held in the background: its clock moved on, its expiry timer did not run.
		await page.clock.setSystemTime(Date.now() + 2 * 3600_000);
		if (trigger === 'a request') await openItems(page, 'All');
		else await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

		await expect(page.getByTestId('session-prompt')).toBeVisible();
	});
