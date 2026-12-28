<script lang="ts">
	/**
	 * Send a selection to a project: the rows a dataset's search answered, or the rows a region of its atlas selected.
	 * Each becomes an item of the project, appended to one still taking items (draft or labeling) or to a new project
	 * created around the selection, optionally labelled as one class of the project's labels. A new project is made with
	 * its classes, what they are marked as and how to label, as the New project form makes one: an item is labelled with
	 * its project's classes, so a project without any would leave every item it is sent unclassable, and one whose classes
	 * cannot mark these items is no choice, and is named under the choice with why. One of the two forms is shown at a
	 * time: an existing project where one can take the items, else a new one. The project's own door decides:
	 * `can_send_items` on it, and the dataset must be one the reader can read.
	 *
	 * SAMPLING (ADR 0034): where the chosen project's strategy is on and the selection is more than a person picks from
	 * by eye (`MANY`), sampling proposes, on asking, which of it to send, each with why; the person unticks what they
	 * would not send, or sends every candidate after all. A send while a proposal is shown names it, so the annotator
	 * records which items sampling chose and which the person added.
	 */
	import { resolve } from '$app/paths';
	import { ChevronRight } from '@lucide/svelte';
	import { tick } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { Button } from '@ui-kit/core/button';
	import { Checkbox } from '@ui-kit/core/checkbox';
	import * as ToggleGroup from '@ui-kit/core/toggle-group';
	import { CLASS_LIST, LONGEST, SHOWN } from '#lib/field-limits.ts';
	import { choosable, classOptions, standing } from '#lib/labels/class-tree.ts';
	import { shapeTypeLabel, toolsTake } from '@workbench/labeling/shape-types';
	import * as Collapsible from '@ui-kit/core/collapsible';
	import { Dialog } from '@ui-kit/core/dialog';
	import { Input } from '@ui-kit/core/input';
	import { NumberInput } from '@ui-kit/core/number-input';
	import { Select } from '@ui-kit/core/select';
	import { Switch } from '@ui-kit/core/switch';
	import { Textarea } from '@ui-kit/core/textarea';
	import { createProject, listProjects, sendItems } from '#lib/api/projects.api.ts';
	import { PROPOSAL_CAP, proposeItems } from '#lib/api/sampling.api.ts';
	import { datasetName, datasetParts, inWords } from '#lib/dataset-label.ts';
	import { reasonText } from '#lib/sampling-reason.ts';
	import { ProjectNaming, SHORT_NAME, SHORT_NAME_RULE } from '#lib/short-name.svelte.ts';
	import { toldSent } from '#lib/told.ts';
	import {
		cannotMark,
		keysToSend,
		marksOf,
		sendItemsFor,
		sendRefusal,
		type SendSource,
	} from '#lib/explore/send.ts';
	import type { Proposal } from '#lib/api/projects.types.ts';

	let {
		open = $bindable(false),
		keys,
		total,
		from,
		origin,
		orgs,
		project = null,
		names = new Map(),
	}: {
		open?: boolean;
		/** The selection's key paths (`doc/…`), as the dataset's descriptor joins them. */
		keys: string[];
		/** How many rows the selection holds, listed or not: more than `keys` is a partial selection, refused. */
		total: number;
		from: SendSource;
		/** Which surface the selection is from, said in the title. */
		origin: 'search' | 'atlas' | 'graph' | 'query' | 'rows' | 'neighbours';
		/** The organisations the reader belongs to: whose projects are offered, and where a new one is made. */
		orgs: string[];
		/** The project the page works in (`?project=`), offered first. */
		project?: string | null;
		/** What each candidate is called, by its key (`namesByKey`); a key with no name is shown as itself. */
		names?: ReadonlyMap<string, string>;
	} = $props();
	const ids = $props.id();

	// Only the projects the reader may send items to, as the store answers it (`?can=can_send_items`).
	const reads = $derived(
		open
			? orgs.map((org) => ({ org, read: listProjects({ tenant: org, can: 'can_send_items' }) }))
			: [],
	);
	/** Of those, only projects still taking items: a send is legal in draft and labeling alone. */
	const taking = $derived(
		reads.flatMap(({ org, read }) =>
			read.current?.ok
				? read.current.data.projects
						.filter((p) => p.state === 'draft' || p.state === 'labeling')
						.map((p) => ({
							id: p.project_id,
							name: `${p.title || p.slug} (${org})`,
							classes: p.ontology.classes,
							samples: p.sampling !== 'off',
							cannot: cannotMark(choosable(standing(p.ontology.classes)), from.mediaKind),
						}))
				: [],
		),
	);
	const fitting = $derived(taking.filter((p) => p.cannot === null));
	const unfit = $derived(taking.filter((p) => p.cannot !== null));
	/** Those by why, which many share: what their classes are marked as. */
	const unfitBy = $derived([...Map.groupBy(unfit, (p) => p.cannot?.marked)]);
	const failed = $derived(
		reads.flatMap(({ org, read }) =>
			read.current && !read.current.ok ? [`${org}: ${read.current.detail}`] : [],
		),
	);
	const loading = $derived(reads.some(({ read }) => read.current === undefined));

	/** The form the person asked for; until they do, an existing project where one can take the items, or where the
	 *  projects could not all be read, since one of those may. */
	let asked = $state<'existing' | 'new' | null>(null);
	const form = $derived(
		asked ?? (loading || fitting.length > 0 || failed.length > 0 ? 'existing' : 'new'),
	);

	/** The project the person chose, which a list read later never takes back; until they do, the page's own when it can
	 *  take these. */
	let picked = $state<string | null>(null);
	const chosen = $derived(picked ?? (fitting.some((p) => p.id === project) ? (project ?? '') : ''));
	const into = $derived(taking.find((p) => p.id === chosen) ?? null);
	/** The page's own project, where its classes cannot mark these items: why it is not the one chosen. */
	const passed = $derived(unfit.find((p) => p.id === project) ?? null);
	/** The chosen project's labels a whole item may carry, to send the selection as one of them: the door refuses a send
	 *  under a class that is only drawn. */
	const labels = $derived(
		choosable(standing(into?.classes ?? [])).filter((c) => toolsTake(c.tools, 'tag')),
	);
	const paths = $derived(classOptions(into?.classes ?? []));
	/** The label to send as, one of the chosen project's: a new choice of project starts with none. */
	let label = $derived.by((): string => {
		void chosen;
		return '';
	});
	/** More items than a person picks from by eye. */
	const MANY = 10;
	const samples = $derived((into?.samples ?? false) && keys.length > MANY);
	/** Whether the person asked to send only some of the items; a new choice of project starts with all of them. */
	let some = $derived.by((): boolean => {
		void chosen;
		return false;
	});
	/** How many sampling is asked to propose: 50, or half the candidates when that is fewer. */
	let proposeCount = $derived<number | null>(
		Math.min(50, Math.ceil(keys.length / 2), PROPOSAL_CAP),
	);
	/** What sampling proposed for the chosen project; a new choice of project starts with none. */
	let proposal = $derived.by((): Proposal | null => {
		void chosen;
		return null;
	});
	/** The proposed keys the person leaves ticked. */
	const ticked = new SvelteSet<string>();
	/** Whether the send carries every candidate after all, beside what sampling chose. */
	let everyCandidate = $state(false);
	let proposing = $state(false);
	const sendKeys = $derived(
		keysToSend(
			keys,
			proposal
				? { chosen: new Set(proposal.chosen.map((c) => c.key)), ticked, everyCandidate }
				: null,
		),
	);

	async function propose(): Promise<void> {
		if (!chosen || proposing) return;
		const count = Math.trunc(proposeCount ?? 0);
		if (!(count >= 1 && count <= PROPOSAL_CAP)) {
			error = `Propose between 1 and ${Math.min(keys.length, PROPOSAL_CAP)} items.`;
			return;
		}
		proposing = true;
		error = '';
		const result = await proposeItems(chosen, {
			dataset: from.dataset,
			table: from.table,
			keys,
			count,
		});
		proposing = false;
		if (!result.ok) {
			error = result.detail;
			return;
		}
		ticked.clear();
		for (const c of result.data.chosen) ticked.add(c.key);
		everyCandidate = false;
		proposal = result.data;
	}

	function discardProposal(): void {
		proposal = null;
		some = false;
		ticked.clear();
		everyCandidate = false;
	}

	const naming = new ProjectNaming();
	/** Whether the short name's field is shown: when the person asks for it, or the title gives none. */
	let shortShown = $state(false);
	const nameless = $derived(naming.title !== '' && naming.short === '');
	let shortField = $state<HTMLInputElement | null>(null);
	let countField = $state<HTMLElement | null>(null);
	let newClasses = $state('');
	let instructions = $state('');
	const marks = $derived(marksOf(from.mediaKind));
	let newShape = $derived<string>(marks[0]!);
	const newClassNames = $derived([
		...new Set(
			newClasses
				.split(',')
				.map((c) => c.trim())
				.filter(Boolean),
		),
	]);
	let newOrg = $derived(orgs[0] ?? '');
	let sending = $state(false);
	let error = $state('');
	let done = $state<{ projectId: string; sent: number; already: number } | null>(null);

	const refusal = $derived(sendRefusal({ fetched: keys.length, total }));
	const count = $derived(`${total.toLocaleString()} item${total === 1 ? '' : 's'}`);
	const items = (n: number): string => `${n.toLocaleString()} item${n === 1 ? '' : 's'}`;

	async function sendTo(projectId: string): Promise<void> {
		sending = true;
		error = '';
		const proposed = proposal?.project_id === projectId ? proposal : null;
		const result = await sendItems({
			projectId,
			items: sendItemsFor(proposed ? sendKeys : keys, from, label),
			...(proposed ? { proposal: proposed.proposal_id } : {}),
		});
		sending = false;
		// The door's own words: a 403 names the missing role, a 409 a project no longer taking items.
		if (result.ok) {
			done = { projectId, sent: result.data.sent, already: result.data.already };
			discardProposal();
		} else error = result.detail;
	}

	async function createAndSend(): Promise<void> {
		if (!naming.short || !newOrg || newClassNames.length === 0 || sending) return;
		sending = true;
		error = '';
		const created = await createProject({
			tenant: newOrg,
			slug: naming.short,
			title: naming.title.trim(),
			instructions: instructions.trim(),
			ontology: {
				classes: newClassNames.map((name) => ({ name, tools: [newShape], required: false })),
			},
		});
		if (!created.ok) {
			sending = false;
			error = created.detail;
			return;
		}
		// The new project is now the chosen one, read back from the list, so a send that fails is retried by sending
		// alone: the project is not created twice.
		await listProjects({ tenant: newOrg, can: 'can_send_items' }).refresh();
		picked = created.data.project_id;
		asked = 'existing';
		naming.clear();
		shortShown = false;
		newClasses = instructions = '';
		await sendTo(created.data.project_id);
	}

	function reset(next: boolean): void {
		open = next;
		if (next) return;
		done = null;
		asked = null;
		picked = null;
		discardProposal();
		error = '';
	}

	const projectHref = (id: string): string =>
		resolve('/projects/[project]', { project: encodeURIComponent(id) });

	/** The dataset by its name, and its source's where that says more. */
	const dataset = $derived.by((): string => {
		const name = datasetName(from.dataset);
		const source = inWords(datasetParts(from.dataset).source ?? '');
		return source === '' || source === name ? name : `${name} (${source})`;
	});

	/** What the items were listed by, as the dialog says it. */
	const FROM = {
		atlas: 'the atlas selection',
		graph: 'the graph selection',
		query: 'the items of the query’s answer',
		rows: 'the rows listed',
		neighbours: 'the similar items listed',
		search: 'the search results',
	};
</script>

<Dialog.Root bind:open={() => open, reset}>
	<Dialog.Content class="sm:max-w-md" data-testid="send-to-project">
		<Dialog.Title>Send {count} to a project</Dialog.Title>
		<Dialog.Description>
			From {FROM[origin]} in <span title={from.dataset}>{dataset}</span>. The dataset itself is not
			changed.
		</Dialog.Description>

		{#if done}
			<div class="flex flex-col gap-2 text-sm" role="status" data-testid="send-done">
				<p>{toldSent(done.sent, done.already)}</p>
				<!-- `projectHref` resolves the route id. -->
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
				<a class="w-fit underline underline-offset-2" href={projectHref(done.projectId)}
					>Open the project</a
				>
			</div>
		{:else if refusal}
			<p class="text-sm" role="alert" data-testid="send-refused">{refusal}</p>
		{:else}
			{#each failed as reason, i (`${i}:${reason}`)}
				<p class="text-destructive text-sm break-words">The projects could not be read: {reason}</p>
			{/each}
			{#if passed && chosen === ''}
				<p class="text-sm" data-testid="send-unmarkable">
					{passed.name} cannot take {passed.cannot?.items}: its classes are {passed.cannot?.marked} only.
				</p>
			{/if}
			<ToggleGroup.Root
				label="Send to"
				value={form}
				onValueChange={(next) => {
					asked = next as 'existing' | 'new';
					error = '';
				}}
			>
				<ToggleGroup.Item value="existing">Existing project</ToggleGroup.Item>
				<ToggleGroup.Item value="new">New project</ToggleGroup.Item>
			</ToggleGroup.Root>
			{#if form === 'existing'}
				<form
					class="flex flex-col gap-3 text-sm"
					onsubmit={(e) => {
						e.preventDefault();
						if (chosen) void sendTo(chosen);
					}}
				>
					<label class="flex flex-col gap-1">
						<span>Project</span>
						<Select
							bind:value={() => chosen, (id) => (picked = id)}
							ariaLabel="Project"
							data-testid="send-project"
							disabled={!loading && fitting.length === 0}
							placeholder={loading ? 'Reading the projects…' : 'Choose a project'}
							options={fitting.map((p) => ({ value: p.id, label: p.name }))}
						/>
					</label>
					{#if !loading && fitting.length === 0 && failed.length === 0}
						<p class="text-muted-foreground">
							{taking.length === 0
								? 'No project is taking items.'
								: `No project’s classes can mark these items.`}
						</p>
					{/if}
					{#if unfit.length > 0}
						<Collapsible.Root>
							<Collapsible.Trigger
								class="text-muted-foreground hover:text-foreground group flex items-center gap-1 text-xs"
							>
								<ChevronRight
									size={12}
									class="transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none"
								/>
								{unfit.length === 1 ? '1 project' : `${unfit.length} projects`}
								{unfit.length === 1 ? 'has' : 'have'} no class for {unfit[0]?.cannot?.items}
							</Collapsible.Trigger>
							<Collapsible.Content>
								<ul
									class="text-muted-foreground flex max-h-32 flex-col gap-1 overflow-y-auto pt-1 pl-4 text-xs"
									aria-label="Projects with no class for {unfit[0]?.cannot?.items}"
								>
									{#each unfitBy as [marked, projects] (marked)}
										<li class="break-words">
											<span class="text-foreground">Classes are {marked} only:</span>
											{projects.map((p) => p.name).join(', ')}
										</li>
									{/each}
								</ul>
							</Collapsible.Content>
						</Collapsible.Root>
					{/if}
					{#if labels.length > 0}
						<label class="flex flex-col gap-1">
							<span>Label every item as</span>
							<Select
								bind:value={label}
								ariaLabel="Label every item as"
								options={[
									{ value: '', label: 'No label: send them blank' },
									...paths.filter(({ value }) => labels.some((c) => c.name === value)),
								]}
							/>
						</label>
					{/if}
					{#if samples && !some && proposal === null}
						<Button
							type="button"
							variant="ghost"
							size="sm"
							class="w-fit"
							onclick={async () => {
								some = true;
								await tick();
								countField?.focus();
							}}
						>
							Send only some of them…
						</Button>
					{:else if samples && proposal === null}
						<div class="flex flex-wrap items-center gap-2" data-testid="send-propose">
							<NumberInput
								min={1}
								max={Math.min(keys.length, PROPOSAL_CAP)}
								bind:ref={countField}
								bind:value={proposeCount}
								aria-label="How many sampling proposes"
								data-testid="send-propose-count"
							/>
							<Button
								type="button"
								variant="secondary"
								disabled={proposing}
								data-testid="send-propose-run"
								onclick={() => void propose()}
							>
								{proposing
									? 'Proposing…'
									: ['Propose', proposeCount, 'by sampling']
											.filter((part) => part !== null)
											.join(' ')}
							</Button>
							<Button type="button" variant="ghost" onclick={discardProposal}>
								Send all {items(keys.length)} instead
							</Button>
						</div>
					{:else if proposal}
						<div class="flex flex-col gap-2" data-testid="send-proposal">
							<p data-testid="send-proposal-summary">
								Sampling proposes {proposal.chosen.length} of {items(keys.length)}
							</p>
							{#each proposal.notes as note (note)}
								<p class="text-muted-foreground text-xs" data-testid="send-proposal-note">{note}</p>
							{/each}
							{#if proposal.chosen.length > 0}
								<ul class="flex max-h-48 flex-col gap-1 overflow-y-auto">
									{#each proposal.chosen as c (c.key)}
										{@const name = names.get(c.key) ?? c.key}
										<li>
											<label
												class="flex items-center gap-2 text-xs"
												data-testid="send-proposed"
												data-key={c.key}
											>
												<Checkbox
													checked={ticked.has(c.key)}
													onCheckedChange={(on) => (on ? ticked.add(c.key) : ticked.delete(c.key))}
													aria-label={`Send ${name}`}
												/>
												<span class="min-w-0 break-words" title={c.key}>{name}</span>
												<span class="text-muted-foreground ml-auto shrink-0"
													>{reasonText(c.kind, c.score)}</span
												>
											</label>
										</li>
									{/each}
								</ul>
							{/if}
							<label class="flex items-center gap-2 text-xs" data-testid="send-every-candidate">
								<Switch bind:checked={everyCandidate} />
								Also send the items sampling did not choose
							</label>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								class="w-fit"
								data-testid="send-proposal-discard"
								onclick={discardProposal}
							>
								Send all {items(keys.length)} selected instead
							</Button>
						</div>
					{/if}
					<Button
						type="submit"
						class="w-fit"
						disabled={sending || !chosen || (proposal !== null && sendKeys.length === 0)}
					>
						{sending ? 'Sending…' : `Send ${proposal !== null ? items(sendKeys.length) : count}`}
					</Button>
				</form>
			{:else}
				<form
					class="flex flex-col gap-3 text-sm"
					onsubmit={(e) => {
						e.preventDefault();
						void createAndSend();
					}}
				>
					{#if orgs.length > 1}
						<label class="flex flex-col gap-1">
							<span>Organisation</span>
							<Select
								bind:value={newOrg}
								ariaLabel="Organisation"
								options={orgs.map((org) => ({ value: org, label: org }))}
							/>
						</label>
					{/if}
					<label class="flex flex-col gap-1">
						<span>Title</span>
						<Input
							bind:value={naming.title}
							placeholder="e.g. Letters 2026"
							required
							maxlength={LONGEST.title}
							{...SHOWN}
						/>
					</label>
					{#if shortShown || nameless}
						<div class="flex flex-col gap-1">
							<label for="{ids}-short">Short name</label>
							<Input
								id="{ids}-short"
								bind:ref={shortField}
								bind:value={
									() => naming.short,
									(name) => {
										shortShown = true;
										naming.write(String(name));
									}
								}
								onblur={() => naming.left()}
								placeholder="e.g. letters-2026"
								maxlength={LONGEST.shortName}
								pattern={SHORT_NAME}
								required
								title={SHORT_NAME_RULE}
								aria-describedby="{ids}-short-rule"
							/>
							<span id="{ids}-short-rule" class="text-muted-foreground text-xs"
								>What its published table is called by. {SHORT_NAME_RULE}</span
							>
						</div>
					{:else if naming.short}
						<p class="text-muted-foreground flex items-center gap-1 text-xs">
							<span class="min-w-0 break-words" data-testid="send-short"
								>Its published table will be called {naming.short}</span
							>
							<Button
								type="button"
								variant="ghost"
								size="xs"
								aria-label="Change the short name"
								onclick={async () => {
									shortShown = true;
									await tick();
									shortField?.focus();
								}}>Change</Button
							>
						</p>
					{/if}
					<div class="flex flex-col gap-2 sm:flex-row">
						<label class="flex flex-[2] flex-col gap-1">
							<span>Label classes <span class="text-muted-foreground">(comma-separated)</span></span
							>
							<Input
								bind:value={newClasses}
								placeholder="e.g. letter, map, photograph"
								required
								{...CLASS_LIST}
								data-testid="send-new-classes"
							/>
						</label>
						<label class="flex flex-1 flex-col gap-1">
							<span>Marked as</span>
							<Select
								bind:value={newShape}
								ariaLabel="Marked as"
								options={marks.map((kind) => ({ value: kind, label: shapeTypeLabel(kind) }))}
							/>
						</label>
					</div>
					<label class="flex flex-col gap-1">
						<span>Instructions</span>
						<Textarea
							bind:value={instructions}
							rows={3}
							maxlength={LONGEST.instructions}
							placeholder="e.g. Mark every seal, broken ones too; skip stamps."
							aria-describedby="{ids}-readers"
							data-testid="send-new-instructions"
						/>
						<span id="{ids}-readers" class="text-muted-foreground text-xs"
							>Everyone who labels or reviews in the project reads them beside each item.</span
						>
					</label>
					<Button type="submit" class="w-fit" disabled={sending || !newOrg}>
						{sending ? 'Sending…' : `Create and send ${count}`}
					</Button>
				</form>
			{/if}
		{/if}

		{#if error}
			<p class="text-destructive text-sm break-words" role="alert" data-testid="send-error">
				{error}
			</p>
		{/if}
	</Dialog.Content>
</Dialog.Root>
