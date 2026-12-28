<script lang="ts">
	// The head of the canvas's side panel: what the person is doing with this item (labeling it, reviewing someone's
	// submission, waiting for a review, reading it), what still keeps it from being submitted, and the transitions they
	// may make now. A submit saves first; a review that sends the item back carries a note, which its annotator reads
	// here when they open it again. A model's proposals on the item are kept or removed here all at once (Alt+A, Alt+R),
	// each one action on the canvas's undo stack; while one is left the item is not offered for submitting. A label the
	// item was sent with is offered here until the item has it, and holds nothing back. An item in review that the
	// project's judge has read shows what it flagged, each flagged label a button that selects it, and sending a flagged
	// item back asks whether the flag was right (ADR 0026).
	import { tick } from 'svelte';
	import {
		Check,
		CheckCheck,
		CircleAlert,
		CircleCheck,
		CornerUpLeft,
		Hand,
		Send,
		Trash,
		Undo,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { cn } from '@ui-kit/core/utils';
	import { datasetName } from '#lib/dataset-label.ts';
	import { askJudgeAfterSubmit } from '#lib/projects/judge.ts';
	import { fireTaskEvent } from '#lib/api/projects.api.ts';
	import type { Judgement, TaskDetail } from '#lib/api/projects.types.ts';
	import JudgeQuestion from '#lib/projects/JudgeQuestion.svelte';
	import { eventLabel, landsIn } from '#lib/projects/presentation.ts';
	import JudgeVerdict from '#lib/projects/JudgeVerdict.svelte';
	import PersonName from '#lib/identity/PersonName.svelte';
	import SendBackDialog from '#lib/projects/SendBackDialog.svelte';
	import { SETTLES_PROPOSALS, submittable, unsettledProposals } from './classes.ts';
	import type { AnnotatorController } from './controller.svelte.ts';
	import { panelState } from './task-panel.ts';
	import { ANNOTATION_KEYS, REVIEW_KEYS } from './canvas-keys.ts';
	import { ariaKeys, pressed } from '@workbench/keys';
	import { keyIsTaken } from '@workbench/keys/owner';
	import { counted } from '#lib/words.ts';

	let {
		controller,
		task,
		itemName,
		permissions,
		me,
		browsing = false,
		judgement = null,
		explore = null,
		onchanged,
	}: {
		controller: AnnotatorController;
		task: TaskDetail;
		/** What the item is called, for the send-back form's title. */
		itemName: string;
		permissions: readonly string[];
		me: string | null;
		/** A browse pass: the panel says where the item stands, read-only, whatever its state, and offers nothing. */
		browsing?: boolean;
		/** What the project's judge said of the item's submission, where one has read it. */
		judgement?: Judgement | null;
		/** The item's dataset and the item opened in Explore, where the person may read the dataset. */
		explore?: { href: string; dataset: string } | null;
		/** The task after a transition, for the page to show. */
		onchanged: (task: TaskDetail) => void;
	} = $props();

	const panel = $derived(panelState(task, permissions, me, { browsing }));
	const blockers = $derived(controller.blockers);
	const ready = $derived(submittable(blockers));
	/** Why ``event`` cannot be fired now, or null when it can: work is handed on only once it is read here, and with every
	 *  proposal on it kept or removed, as the annotator demands (ADR 0019). */
	function stopped(event: string): string | null {
		if (!SETTLES_PROPOSALS.has(event)) return null;
		if (controller.table === null) return controller.heldHint ?? null;
		if (blockers.proposals > 0) return unsettledProposals(blockers.proposals, event);
		return event === 'submit' && !ready ? 'Fix what the list above names first' : null;
	}
	/** The labels the item was sent with that it does not have, offered to who labels it once its own labels are read. */
	const suggested = $derived(
		panel.mode === 'annotating' && controller.editing
			? [...controller.suggested.keys()].filter((label) => !controller.activeTags.has(label))
			: [],
	);
	const rowNumber = (index: number): string =>
		`#${controller.reviewQueue.findIndex((r) => r.index === index) + 1}`;

	let busy = $state<string | null>(null);
	/** What the last action here refused, with the save the canvas had made when it did: a later save that lands
	 *  answers it, so it is shown only until then. */
	let refused = $state<{ text: string; savedAt: number | null } | null>(null);
	const failure = $derived(
		refused !== null && refused.savedAt === controller.lastSavedAt ? refused.text : null,
	);
	const refuse = (text: string): void => {
		refused = { text, savedAt: controller.lastSavedAt };
	};
	let noteOpen = $state(false);
	let section = $state<HTMLElement | null>(null);
	let heading = $state<HTMLElement | null>(null);

	/** The judge's verdict, shown while the item is in review. */
	const verdict = $derived(task.state === 'in_review' ? judgement : null);
	const flagged = $derived((verdict?.flags.length ?? 0) > 0);
	const rowOf = (shapeId: string) => controller.rows.find((r) => r.id === shapeId);

	/** Fire ``event`` with what its body adds (a send-back's note, what the reviewer said of a judge's flag); true when
	 *  the door took it. */
	async function fire(
		event: string,
		extra: { message?: string; judge_agreed?: boolean } = {},
	): Promise<boolean> {
		if (busy) return false;
		busy = event;
		refused = null;
		const pressed = section?.contains(document.activeElement) ?? false;
		const not = event === 'submit' ? 'submitted' : event === 'fix_and_accept' ? 'accepted' : 'done';
		if (controller.dirty && controller.unread && !(await controller.reread())) {
			// A save landed and its rows could not be read again: the edits made after it cannot be saved until they are,
			// and a transition now would leave them behind.
			busy = null;
			refuse(
				`Not ${not}: the item could not be read again after its last save, so the edits made since cannot be saved yet. Try again in a moment.`,
			);
			return false;
		}
		// A canvas behind the work with nothing unsaved reads it first, so what is judged is the work as it stands.
		if (!controller.dirty && controller.behind) await controller.catchUp();
		if (controller.dirty && controller.readOnly === null) {
			// The item's unsaved edits are saved before any transition: what is submitted (or accepted with a reviewer's
			// fixes) is what is saved, and an item let go or sent on leaves nothing of the person's behind. A save that fails
			// stops the transition.
			await controller.save();
			if (controller.dirty) {
				busy = null;
				refuse(`Not ${not}: ${controller.saveError ?? 'the edits were not saved'}.`);
				return false;
			}
		}
		const result = await fireTaskEvent({
			taskId: task.task_id,
			event,
			...extra,
		});
		busy = null;
		if (result.ok && event === 'submit') askJudgeAfterSubmit(result.data);
		if (!result.ok) {
			refuse(result.detail);
			return false;
		}
		controller.refusalRead();
		onchanged(result.data);
		await tick();
		// The button pressed is gone with the state it was offered in: what the item is now has the focus.
		if (pressed && document.activeElement === document.body) heading?.focus();
		return true;
	}

	/** Whether the reviewer found the judge's flag right, asked when they send a flagged item back; yes until they say no. */
	let flagRight = $state(true);
	function openNote(): void {
		flagRight = true;
		noteOpen = true;
	}
	/** Send the item back with ``note``, saying the judge's flag was wrong only when the reviewer said so. */
	function sendBack(note: string): Promise<boolean> {
		return fire('request_changes', {
			message: note,
			...(flagged && !flagRight ? { judge_agreed: false } : {}),
		});
	}

	const REVIEW_HINTS: Record<string, string> = {
		accept: 'Accept the work as it was submitted (Shift+A)',
		fix_and_accept: 'Save the fixes you made here and accept the work with them (Shift+F)',
		request_changes: 'Send it back to its annotator with a note (Shift+R)',
	};
	const LABELS: Record<string, string> = $derived({
		submit: eventLabel('submit', landsIn([task])),
		release: 'Put back',
		accept: 'Accept',
		fix_and_accept: 'Accept with my fixes',
		request_changes: 'Send back…',
		claim: 'Claim',
	});
	/** A reviewer's verdict by key, from anywhere on the page but a field: Shift+A accepts, Shift+F accepts with the
	 *  fixes made here, Shift+R opens the note that sends it back. Only what the panel offers. */
	function onKeydown(e: KeyboardEvent): void {
		if (panel.mode !== 'reviewing') return;
		if (keyIsTaken(e)) return;
		const event = Object.entries(REVIEW_KEYS).find(([, key]) => pressed(e, key))?.[0];
		if (!event || !panel.actions.includes(event) || noteOpen) return;
		e.preventDefault();
		const why = stopped(event);
		if (why !== null) refuse(why);
		else if (event === 'request_changes') openNote();
		else void fire(event);
	}
	/** What the unclassed marks are called: spans of a text, regions of a picture or a recording, marks when both. */
	const unlabelledNoun = $derived.by(() => {
		const spans = blockers.unlabelled.filter((index) => {
			const row = controller.rows.find((r) => r.index === index);
			return row?.shape === 'text' && row.parentId !== '';
		}).length;
		return spans === 0 ? 'region' : spans === blockers.unlabelled.length ? 'span' : 'mark';
	});
</script>

<svelte:window onkeydown={onKeydown} />

{#snippet blocks()}
	<CircleAlert class="text-warning mt-px size-3.5 shrink-0" aria-hidden="true" />
{/snippet}

<!-- It stands whole whatever the window's height, so what may be long (a note, a judge's words, what blocks a submit, a
     refusal) scrolls within itself past a few lines. -->
<section
	bind:this={section}
	class="border-border flex flex-col gap-2.5 border-b px-3 py-3"
	aria-labelledby="task-panel-title"
	data-testid="task-panel"
	data-mode={panel.mode}
>
	<div>
		<h2
			id="task-panel-title"
			bind:this={heading}
			tabindex="-1"
			class="text-base outline-none"
			data-testid="task-panel-title"
		>
			{panel.title}
		</h2>
		<p class="text-muted-foreground text-xs">{panel.detail}</p>
		{#if explore}
			<p class="text-muted-foreground mt-1 text-xs" data-testid="task-dataset">
				From <span title={explore.dataset}>{datasetName(explore.dataset)}</span> ·
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved by `#lib/item-link.ts` -->
				<a class="text-primary underline-offset-2 hover:underline" href={explore.href}
					>Open in Explore</a
				>
			</p>
		{/if}
	</div>

	{#if panel.note}
		<blockquote
			class="max-h-24 overflow-y-auto bg-warning/10 rounded-md px-3 py-2 text-xs"
			data-testid="review-note"
		>
			<PersonName principal={panel.note.by} people={task.people} />:
			{panel.note.message}
		</blockquote>
	{/if}

	{#if verdict && (panel.mode === 'reviewing' || panel.mode === 'waiting')}
		<div class="max-h-32 overflow-y-auto" data-testid="task-judge">
			<JudgeVerdict
				judgement={verdict}
				shapeName={(id) => rowOf(id)?.label || null}
				onshape={(id) => {
					const row = rowOf(id);
					if (row) controller.pick(row.index);
				}}
			/>
		</div>
	{/if}

	{#if panel.mode === 'annotating' && controller.table !== null && (controller.classDefs.length > 0 || blockers.proposals > 0)}
		<ul
			class="flex max-h-28 flex-col gap-1.5 overflow-y-auto text-xs *:shrink-0"
			data-testid="submit-check"
			aria-label="Before submitting"
		>
			{#if blockers.proposals > 0}
				<li class="flex gap-2">
					{@render blocks()}
					<span data-testid="submit-check-proposals"
						>{unsettledProposals(blockers.proposals, 'submit')}</span
					>
				</li>
			{/if}
			{#if blockers.empty}
				<li class="flex gap-2">
					{@render blocks()}
					{task.media.kind === 'text'
						? "Nothing is marked yet: mark the item's spans first."
						: "Nothing is labeled yet: draw the item's regions first."}
				</li>
			{/if}
			{#if blockers.unlabelled.length > 0}
				<li class="flex gap-2">
					{@render blocks()}
					<span
						>{counted(blockers.unlabelled.length, unlabelledNoun)} without a class:
						{#each blockers.unlabelled.slice(0, 8) as index, i (index)}
							{i > 0 ? ', ' : ''}<button
								type="button"
								class="underline underline-offset-2"
								onclick={() => controller.pick(index)}>{rowNumber(index)}</button
							>
						{/each}{blockers.unlabelled.length > 8 ? ' …' : ''}</span
					>
				</li>
			{/if}
			{#each blockers.wrong.slice(0, 8) as { index, why } (`${index} ${why}`)}
				<li class="flex gap-2">
					{@render blocks()}
					<span
						><button
							type="button"
							class="underline underline-offset-2"
							onclick={() => controller.pick(index)}>{rowNumber(index)}</button
						>: {why}</span
					>
				</li>
			{/each}
			{#if blockers.wrong.length > 8}
				<li class="flex gap-2">{@render blocks()} and {blockers.wrong.length - 8} more</li>
			{/if}
			{#if blockers.unrelated.length > 0}
				<li class="flex gap-2">
					{@render blocks()}
					Required {blockers.unrelated.length === 1 ? 'relation' : 'relations'}, not drawn yet: {blockers.unrelated.join(
						', ',
					)}
				</li>
			{/if}
			{#if blockers.missing.length > 0}
				<li class="flex gap-2">
					{@render blocks()}
					Required, not on the item yet: {blockers.missing.join(', ')}
				</li>
			{/if}
			{#if ready && controller.classDefs.length > 0}
				<li class="text-muted-foreground flex gap-2">
					<CircleCheck class="text-success mt-px size-3.5 shrink-0" aria-hidden="true" />
					Every region has a class{controller.classDefs.some((c) => c.required)
						? ' and every required class is here'
						: ''}.
				</li>
			{/if}
		</ul>
	{/if}

	{#if panel.mode === 'reviewing' && blockers.proposals > 0}
		<p class="flex gap-2 text-xs">
			{@render blocks()}
			<span data-testid="review-check-proposals"
				>{unsettledProposals(blockers.proposals, 'accept')}</span
			>
		</p>
	{/if}

	{#if blockers.proposals > 0 && controller.editing && !browsing}
		<div class="flex flex-wrap gap-1.5" role="group" aria-label="The item's proposals">
			<Button
				size="sm"
				variant="secondary"
				class="flex-1"
				aria-keyshortcuts={ariaKeys(ANNOTATION_KEYS.keepAll)}
				title="Keep every proposal on this item as yours (Alt+A)"
				data-testid="keep-all-proposals"
				onclick={() => controller.keepAllProposals()}
			>
				<Check class="size-3.5" /> Keep all ({blockers.proposals})
			</Button>
			<Button
				size="sm"
				variant="secondary"
				class="flex-1"
				aria-keyshortcuts={ariaKeys(ANNOTATION_KEYS.removeAll)}
				title="Remove every proposal from this item (Alt+R)"
				data-testid="remove-all-proposals"
				onclick={() => controller.removeAllProposals()}
			>
				<Trash class="size-3.5" /> Remove all ({blockers.proposals})
			</Button>
		</div>
	{/if}

	{#if suggested.length > 0}
		<div class="flex flex-wrap gap-1.5" role="group" aria-labelledby="sent-suggestion">
			<p id="sent-suggestion" class="text-muted-foreground w-full text-xs">
				Suggested when the item was sent
			</p>
			{#each suggested as label (label)}
				<Button
					size="sm"
					variant="secondary"
					class="flex-1"
					title="Label the item {label}, as it was suggested when it was sent"
					onclick={() => controller.toggleTag(label)}
				>
					<Check class="size-3.5" /> Take {label}
				</Button>
			{/each}
		</div>
	{/if}

	{#if panel.actions.length > 0}
		<div class="flex flex-wrap gap-1.5">
			{#each panel.actions as event (event)}
				<Button
					size="sm"
					variant={event === 'submit' || event === 'accept' || event === 'claim'
						? 'default'
						: 'secondary'}
					class={cn(event === 'submit' && 'flex-1')}
					disabled={busy !== null || stopped(event) !== null}
					title={stopped(event) ?? REVIEW_HINTS[event]}
					data-testid={`task-${event}`}
					onclick={() => (event === 'request_changes' ? openNote() : void fire(event))}
				>
					{#if event === 'submit'}<Send class="size-3.5" />
					{:else if event === 'accept'}<Check class="size-3.5" />
					{:else if event === 'fix_and_accept'}<CheckCheck class="size-3.5" />
					{:else if event === 'request_changes'}<CornerUpLeft class="size-3.5" />
					{:else if event === 'claim'}<Hand class="size-3.5" />
					{:else}<Undo class="size-3.5" />{/if}
					{busy === event ? 'Working…' : (LABELS[event] ?? event)}
				</Button>
			{/each}
		</div>
	{/if}
	{#if failure}
		<p
			class="text-destructive cut-lines cut-fade max-h-20 shrink-0 overflow-y-auto text-xs break-words"
			role="alert"
			data-testid="task-failure"
		>
			{failure}
		</p>
	{/if}
</section>

{#snippet judgeQuestion()}
	<JudgeQuestion bind:agreed={flagRight} />
{/snippet}

<SendBackDialog
	bind:open={noteOpen}
	title="Send back {itemName}"
	description="Say what should change: the note goes to its annotator with the item."
	placeholder="e.g. The second box cuts off the signature."
	busy={busy !== null}
	question={flagged ? judgeQuestion : undefined}
	testid="send-back-dialog"
	onsend={sendBack}
/>
