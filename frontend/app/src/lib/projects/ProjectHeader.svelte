<script lang="ts">
	// A project's one header line, on every screen: its name and the screen shown, its state and the reader's role each a
	// quiet word (what the role lets them do is its tooltip), and what may be done with the project now. Under it, one
	// line each, what it is and how to label it, the instructions opening whole.
	import { BookOpenText, ChevronDown, CircleUser, RefreshCw, Inbox } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { StatusMark } from '@ui-kit/core/status-mark';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import type { LegalEvent, Project } from '#lib/api/projects.types.ts';
	import {
		EVENT_LABELS,
		EVERY_ROLE,
		eventLabel,
		PROJECT_STATE_LABELS,
		PROJECT_STATE_STATUS,
		roleSummary,
		roleWord,
	} from './presentation.ts';

	let {
		project,
		name,
		screen,
		instructed = false,
		permissions,
		authorizationOff,
		events,
		canSend,
		busy,
		reading,
		onevent,
		onsend,
		onrefresh,
	}: {
		project: Project;
		name: string;
		/** The screen shown, by its name in the sidebar. */
		screen: string;
		/** Whether the screen says the project's instructions itself, so they are not said here too. */
		instructed?: boolean;
		permissions: readonly string[];
		authorizationOff: boolean;
		/** The transitions offered here: the state's, that the reader's role allows. */
		events: readonly LegalEvent[];
		canSend: boolean;
		busy: boolean;
		/** Whether the page is being read again. */
		reading: boolean;
		onevent: (event: string) => void;
		onsend: () => void;
		onrefresh: () => void;
	} = $props();

	const uid = $props.id();
	const stateSaid = $derived(PROJECT_STATE_LABELS[project.state]);
	const role = $derived(authorizationOff ? 'Every role' : roleWord(permissions));
	const roleSaid = $derived(authorizationOff ? EVERY_ROLE : roleSummary(permissions));

	/** Longer than this, or of several lines, the instructions are cut to one with a way to the whole. */
	const ONE_LINE = 140;
	const long = $derived(
		(project.instructions ?? '').length > ONE_LINE || (project.instructions ?? '').includes('\n'),
	);
	let whole = $state(false);
</script>

<header class="flex flex-col gap-2">
	<div class="flex min-w-0 items-center gap-3">
		<h1 class="min-w-0 truncate text-xl" title="{project.tenant} / {project.slug}">{name}</h1>
		<span class="text-muted-foreground/50 text-xl" aria-hidden="true">/</span>
		<h2 id="project-screen" class="text-muted-foreground text-xl" data-testid="project-screen">
			{screen}
		</h2>
		<span
			class="ml-1 inline-flex shrink-0 items-center gap-1.5 text-sm"
			data-testid="project-state"
		>
			<StatusMark tone={PROJECT_STATE_STATUS[project.state].tone} />{stateSaid}
		</span>
		<Tooltip.Root>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					<button
						{...props}
						type="button"
						class="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex shrink-0 items-center gap-1.5 text-sm outline-none focus-visible:ring-2"
						aria-describedby="{uid}-role"
						data-testid="reader-role"
					>
						<CircleUser class="size-3.5" aria-hidden="true" />{role}
					</button>
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Content side="bottom">{roleSaid}</Tooltip.Content>
		</Tooltip.Root>
		<span id="{uid}-role" class="sr-only">{roleSaid}</span>
		<div class="ml-auto flex shrink-0 items-center gap-2">
			<Button
				variant="ghost"
				size="icon-sm"
				aria-label="Refresh"
				title="Read the project again"
				onclick={onrefresh}
			>
				<RefreshCw
					class={['size-3.5', reading && 'motion-safe:animate-spin'].filter(Boolean).join(' ')}
				/>
			</Button>
			{#if canSend}
				<Button variant="secondary" size="sm" onclick={onsend}>
					<Inbox class="size-3.5" />
					{EVENT_LABELS['send']}
				</Button>
			{/if}
			{#each events as { event } (event)}
				<!-- A project in draft takes no work yet: opening it is what its page is for. -->
				<Button
					variant={event === 'open' && project.state === 'draft' ? 'default' : 'secondary'}
					size="sm"
					disabled={busy}
					onclick={() => onevent(event)}
				>
					{eventLabel(event)}
				</Button>
			{/each}
		</div>
	</div>
	{#if project.description}
		<p class="text-muted-foreground max-w-4xl truncate text-sm" title={project.description}>
			{project.description}
		</p>
	{/if}
	{#if project.instructions && !instructed}
		<div
			class="text-muted-foreground flex max-w-4xl items-start gap-2 text-sm"
			data-testid="instructions"
		>
			<BookOpenText class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
			<p class={['min-w-0', whole ? 'text-foreground whitespace-pre-line' : 'truncate']}>
				<span class="sr-only">Instructions: </span>{project.instructions}
			</p>
			{#if long}
				<Button
					variant="ghost"
					size="xs"
					class="-mt-0.5 shrink-0"
					aria-expanded={whole}
					onclick={() => (whole = !whole)}
				>
					{whole ? 'Less' : 'Instructions'}
					<ChevronDown class={whole ? 'rotate-180' : ''} />
				</Button>
			{/if}
		</div>
	{/if}
</header>
