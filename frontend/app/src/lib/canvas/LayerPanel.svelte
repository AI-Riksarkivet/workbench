<script lang="ts">
	// The Layers section of the side panel: the annotations by class, or by another column, each layer shown or hidden, in a
	// colour and at an opacity of its own; by class, each class of the project, held by the item or not. All of it is how
	// this person sees the item, never saved with the annotations: a class's look is kept in their browser
	// (`label-look.svelte.ts`), another layer's for as long as they are grouped so.
	import { Button } from '@ui-kit/core/button';
	import { ColorPicker } from '@ui-kit/core/color-picker';
	import { Select } from '@ui-kit/core/select';
	import { cn } from '@ui-kit/core/utils';
	import EyeButton from './EyeButton.svelte';
	import SidebarSection from './SidebarSection.svelte';
	import type { People } from '#lib/api/projects.types.ts';
	import { personName } from '#lib/identity/people.ts';
	import { classColours } from '#lib/labels/class-colours.ts';
	import { statusWord } from './statusStyle.ts';
	import type { AnnotatorController } from './controller.svelte.ts';

	let { controller, people = {} }: { controller: AnnotatorController; people?: People } = $props();

	let open = $state(true);

	const byClass = $derived(controller.groupByColumn === 'label');
	const byPerson = $derived(controller.groupByColumn === 'reviewer');

	const columnName = (column: string): string =>
		column === 'reviewer' ? 'Person' : column.charAt(0).toUpperCase() + column.slice(1);

	/** A class by its name, and what has none as its shapes' own names over the picture say it. */
	const className = (label: string): string => label || 'No class';

	/** A layer by the words the sidebar uses: a status as the list says it, who last changed a shape by their name, and the
	 *  annotations with nothing in the column as None. */
	const layerName = (value: string): string => {
		if (byClass) return className(value);
		if (value === '') return 'None';
		if (byPerson) return personName(value, people);
		return controller.groupByColumn === 'status' ? statusWord(value) : value;
	};

	/** Whether any layer can be hidden: one that cannot then keeps the eye's place, so the names stand in one column. */
	const eyes = $derived(controller.layers.some((layer) => layer.hideable));
	/** Whether the picture draws any, the colours' own place where they are not of a class. */
	const pictured = $derived(controller.layers.some((layer) => layer.drawn));

	/** The colours offered ready: the project's own for its classes, so a colour changed goes back to one press away. */
	const ready = $derived(
		[...classColours(controller.classDefs)].map(([label, value]) => ({ label, value })),
	);
</script>

{#snippet place()}<span class="size-6 shrink-0"></span>{/snippet}

<SidebarSection title="Layers" bind:open data-testid="layer-panel">
	<div class="flex flex-col gap-2 px-3 pb-3">
		<div class="flex items-center gap-2">
			<span class="text-muted-foreground shrink-0 text-xs">Group by</span>
			<div class="min-w-0 flex-1">
				<Select
					options={controller.groupColumns.map((c) => ({ value: c, label: columnName(c) }))}
					bind:value={() => controller.groupByColumn, (column) => controller.setGroupBy(column)}
					ariaLabel="Group annotations by column"
					size="sm"
				/>
			</div>
		</div>

		<ul class="flex flex-col gap-0.5">
			{#each controller.layers as layer (layer.name)}
				{@const name = layerName(layer.name)}
				{@const [one = '', ...more] = layer.colours}
				<li
					class="hover:bg-muted/50 flex min-h-6 items-center gap-1.5 rounded-sm pr-1"
					style:padding-left={layer.level > 0 ? `${layer.level * 0.875}rem` : undefined}
				>
					<!-- What neither the picture nor the time strip draws (a tag, a span of text) has its class's colour and nothing
					     else of these; a region of time has no opacity. -->
					{#if layer.hideable}
						<EyeButton
							what="layer {name}{layer.under > 0 ? ` and the ${layer.under} under it` : ''}"
							shown={!layer.hidden}
							title={layer.under > 0 ? `${name} and the ${layer.under} under it` : ''}
							onclick={() => controller.toggleLayer(layer.name)}
						/>
					{:else if eyes}
						{@render place()}
					{/if}
					{#if layer.drawn || byClass}
						<ColorPicker
							label="Colour of layer {name}"
							title={layer.drawn && !layer.group ? 'Colour and opacity' : 'Colour'}
							swatches={ready}
							mix={layer.colours}
							bind:value={
								() => (more.length === 0 ? one : ''),
								(colour) => controller.setLayerLook(layer.name, { colour })
							}
							bind:alpha={
								() => (layer.drawn && !layer.group ? layer.opacity : undefined),
								(opacity) => controller.setLayerLook(layer.name, { opacity })
							}
						>
							<Button
								variant="secondary"
								size="xs"
								disabled={!layer.changed}
								onclick={() => controller.setLayerLook(layer.name, null)}
							>
								Reset
							</Button>
						</ColorPicker>
					{:else if pictured}
						{@render place()}
					{/if}
					<span
						class={cn(
							'flex-1 truncate text-xs',
							(layer.hidden || (layer.count === 0 && !layer.group)) && 'text-muted-foreground',
							layer.hidden && 'line-through',
						)}
						title={byPerson && layer.name ? layer.name : name}
					>
						{name}
					</span>
					{#if !layer.group}
						<span class="text-muted-foreground text-xs tabular-nums">{layer.count}</span>
					{/if}
				</li>
			{/each}
		</ul>

		{#if controller.hiddenClasses.length > 0}
			{@const names = controller.hiddenClasses.map(className)}
			<div class="flex items-center justify-between gap-2">
				<span class="text-muted-foreground min-w-0 truncate text-xs" title={names.join(', ')}>
					Hidden by class: {names.join(', ')}
				</span>
				<Button
					variant="ghost"
					size="xs"
					aria-label="Show the hidden classes"
					onclick={() => controller.showClasses(controller.hiddenClasses)}
				>
					Show
				</Button>
			</div>
		{/if}
	</div>
</SidebarSection>
