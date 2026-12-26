<script lang="ts">
	// The designer's LIVE PREVIEW — the workspace the current draft would build, updating as
	// either view (form or YAML) edits the same draft. Each strip mirrors a real surface the
	// ontology drives: the drawing rail, the quick-label chips, the classification bar, the
	// span keymap, the inspector's transcription/typed fields, the link rail. It previews the
	// CONTROL surfaces, not the canvas — pixels come from the item, and the contract is what a
	// template decides. Its lists are told by their place: while a draft is typed two of its names may be the same.
	import { Badge } from '@ui-kit/core/badge';
	import { Chip } from '@ui-kit/core/chip';
	import { Kbd } from '@ui-kit/core/kbd';
	import { LinkHorizontal, Square, SquareDashed, Timer, Waypoints } from '@lucide/svelte';
	import { previewModel } from './task-preview.ts';
	import { shapeTypeLabel } from '@workbench/labeling/shape-types';
	import type { TaskDraft } from './task-yaml.ts';

	let { draft }: { draft: TaskDraft } = $props();
	const model = $derived(previewModel(draft));
	const TOOL_ICONS: Record<string, typeof Square> = {
		bbox: Square,
		polygon: Waypoints,
		mask: SquareDashed,
		segment: Timer,
	};
</script>

<div
	class="border-border flex flex-col gap-2 rounded-md border border-dashed p-2 text-xs"
	data-testid="task-preview"
>
	<span class="text-muted-foreground text-xs font-medium">Preview — what annotators get</span>
	{#if model.empty}
		<p class="text-muted-foreground" data-testid="preview-empty">
			No labels yet — the workspace would be unconstrained (every tool, free-text labels).
		</p>
	{:else}
		{#if model.draw.length}
			<div class="flex flex-wrap items-center gap-1" data-testid="preview-toolbar">
				<span class="text-muted-foreground w-16 shrink-0 text-xs">toolbar</span>
				{#each model.draw as tool (tool)}
					{@const Icon = TOOL_ICONS[tool] ?? Square}
					<span
						class="border-border bg-background inline-flex items-center gap-1 rounded-xs border px-1.5 py-0.5"
					>
						<Icon class="size-3" />
						{shapeTypeLabel(tool)}
					</span>
				{/each}
			</div>
		{/if}
		{#if model.labels.length}
			<div class="flex flex-wrap items-center gap-1" data-testid="preview-labels">
				<span class="text-muted-foreground w-16 shrink-0 text-xs">labels</span>
				{#each model.labels as label, i (i)}
					<Badge variant="outline">
						{label.name}{#if label.required}<span
								class="text-destructive"
								title="required on every completed item">*</span
							>{/if}
					</Badge>
				{/each}
			</div>
		{/if}
		{#if model.tags.length}
			<div class="flex flex-wrap items-center gap-1" data-testid="preview-tags">
				<span class="text-muted-foreground w-16 shrink-0 text-xs">item tags</span>
				{#each model.tags as tag, i (i)}
					<Chip label={tag} />
				{/each}
			</div>
		{/if}
		{#if model.spans.length}
			<div class="flex flex-wrap items-center gap-1" data-testid="preview-spans">
				<span class="text-muted-foreground w-16 shrink-0 text-xs">text spans</span>
				{#each model.spans.slice(0, 9) as span, i (i)}
					<span
						class="border-border bg-background inline-flex items-center gap-1 rounded-xs border px-1.5 py-0.5"
					>
						<Kbd class="h-4 min-w-4 px-1">{i + 1}</Kbd>
						{span}
					</span>
				{/each}
			</div>
		{/if}
		{#each model.inspectors as row, i (i)}
			<div class="flex flex-wrap items-center gap-1" data-testid="preview-inspector">
				<span class="text-muted-foreground w-16 shrink-0 text-xs">inspector</span>
				{row.class}:
				{#if row.transcribe}
					<Badge variant="outline">Transcription</Badge>
				{/if}
				{#each row.fields as field, i (i)}
					<span class="border-border bg-background rounded-xs border px-1.5 py-0.5">
						{field.name}
						<span class="text-muted-foreground">
							{field.options.length ? field.options.join(' | ') : field.type}{field.required
								? ' *'
								: ''}
						</span>
					</span>
				{/each}
			</div>
		{/each}
		{#if model.relations.length}
			<div class="flex flex-wrap items-center gap-1" data-testid="preview-relations">
				<span class="text-muted-foreground w-16 shrink-0 text-xs">relations</span>
				{#each model.relations as rel, i (i)}
					<span
						class="border-border bg-background inline-flex items-center gap-1 rounded-xs border px-1.5 py-0.5"
					>
						<LinkHorizontal class="size-3" />
						{rel.name}
						<span class="text-muted-foreground">{rel.from.join('/')} → {rel.to.join('/')}</span>
					</span>
				{/each}
			</div>
		{/if}
	{/if}
</div>
