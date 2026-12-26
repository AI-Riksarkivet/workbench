<script lang="ts">
	/** One picture, its labels beside it as a list, and a box drawn round what a label is of. The labels are this page's: a
	 *  reload starts afresh. */
	import { EditableImage, type CommitShape, type GeometryUpdate } from '@workbench/image/edit';
	import { Hand } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { COLOURS, MORNING, tableOf, type Label } from './harbour.ts';

	/** What each kind of label is drawn with. */
	const TOOLS = { Boat: 'rect', House: 'rect', Quay: 'polygon' } as const;
	type Kind = keyof typeof TOOLS;
	const KINDS = Object.keys(TOOLS) as Kind[];

	/** What a drag on the picture does: draws a label of a kind, or moves the picture. Null selects and changes. */
	let doing = $state<Kind | 'pan' | null>(null);
	const tool = $derived(doing === null ? 'select' : doing === 'pan' ? 'pan' : TOOLS[doing]);
	let labels = $state.raw<readonly Label[]>(MORNING);
	let selected = $state<number | null>(null);
	const table = $derived(tableOf(labels));

	const toggle = (one: Kind | 'pan') => () => (doing = doing === one ? null : one);

	function draw({ type, x, y, width, height, polygon }: CommitShape): void {
		if (doing === null || doing === 'pan') return;
		const name = `${doing} ${labels.filter(({ kind }) => kind === doing).length + 1}`;
		const outline = type === 'polygon' && polygon ? { outline: polygon } : {};
		labels = [...labels, { kind: doing, name, x, y, width, height, ...outline }];
		selected = labels.length - 1;
		doing = null;
	}

	function change(row: number, { x, y, w, h, polygon }: GeometryUpdate): void {
		labels = labels.map((label, i) =>
			i === row
				? {
						...label,
						x,
						y,
						width: w,
						height: h,
						...(label.outline && polygon && { outline: polygon }),
					}
				: label,
		);
	}

	function remove(): void {
		labels = labels.filter((_, i) => i !== selected);
		selected = null;
	}
</script>

<main class="bg-background text-foreground flex h-dvh flex-col text-sm">
	<header class="flex h-12 shrink-0 items-center gap-4 px-4">
		<h1 class="font-medium">The harbour in the morning</h1>
		<div class="flex items-center gap-1" role="group" aria-label="Tools">
			<Button
				variant="ghost"
				size="sm"
				class="aria-pressed:bg-muted"
				aria-pressed={doing === 'pan'}
				onclick={toggle('pan')}
			>
				<Hand />
				Pan
			</Button>
			{#each KINDS as kind (kind)}
				<Button
					variant="ghost"
					size="sm"
					class="aria-pressed:bg-muted"
					aria-pressed={doing === kind}
					onclick={toggle(kind)}
				>
					<span class="size-2 rounded-full" style:background={COLOURS.get(kind)}></span>
					Draw a {kind.toLowerCase()}
				</Button>
			{/each}
		</div>
		<a class="text-muted-foreground hover:text-foreground ml-auto text-xs" href="/look.html"
			>Only look</a
		>
	</header>
	<div class="flex min-h-0 flex-1 gap-2 px-2 pb-2">
		<section
			class="bg-card border-border min-w-0 flex-1 overflow-hidden rounded-lg border"
			aria-label="Picture"
		>
			<EditableImage
				src="/morning.png"
				label="A harbour with houses and three boats"
				{table}
				colours={COLOURS}
				{tool}
				{selected}
				ondraw={draw}
				onchange={change}
				onselect={(row) => (selected = row)}
				onremove={remove}
			/>
		</section>
		<aside class="flex w-56 shrink-0 flex-col gap-1" aria-label="Labels">
			{#each labels as { name, kind, width, height }, row (row)}
				<Button
					variant="ghost"
					size="sm"
					class="aria-pressed:bg-muted justify-start"
					aria-pressed={selected === row}
					onclick={() => (selected = selected === row ? null : row)}
				>
					<span class="size-2 shrink-0 rounded-full" style:background={COLOURS.get(kind)}></span>
					{name}
					<span class="text-muted-foreground ml-auto text-xs tabular-nums">
						{Math.round(width)} × {Math.round(height)}
					</span>
				</Button>
			{/each}
			{#if selected !== null}
				<Button variant="outline" size="sm" class="mt-2 self-start" onclick={remove}>
					Remove {labels[selected]?.name}
				</Button>
			{/if}
		</aside>
	</div>
</main>
