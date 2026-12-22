<script lang="ts">
	// Layers section (lives inside the sidebar). Group-by column + per-group
	// visibility + color, bound to the controller's LayerStore.
	import { Eye, EyeOff } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Select } from '@ui-kit/core/select';
	import { cn } from '@ui-kit/core/utils';
	import SidebarSection from './SidebarSection.svelte';
	import { statusWord } from './statusStyle.ts';
	import type { AnnotatorController } from './controller.svelte.ts';

	let { controller }: { controller: AnnotatorController } = $props();

	let open = $state(true);

	/** A layer by the words the sidebar uses: a status as the list says it, and the annotations with nothing in the
	 *  column as None. */
	const layerName = (value: string): string => {
		if (value === '') return 'None';
		return controller.groupByColumn === 'status' ? statusWord(value) : value;
	};

	// The trigger shows the controller's column, which loading a unit re-seeds from the layer store; a pick is pushed
	// to the controller in the pick's own handler.
	let groupChoice = $derived(controller.groupByColumn);
</script>

<SidebarSection title="Layers" bind:open data-testid="layer-panel">
	<div class="flex flex-col gap-2 px-3 pb-3">
		<div class="flex items-center gap-2">
			<span class="text-muted-foreground shrink-0 text-xs">Group by</span>
			<div class="min-w-0 flex-1">
				<Select
					options={controller.groupColumns.map((c) => ({
						value: c,
						label: c.charAt(0).toUpperCase() + c.slice(1),
					}))}
					bind:value={groupChoice}
					onValueChange={(column) => controller.setGroupBy(column)}
					ariaLabel="Group annotations by column"
					size="sm"
				/>
			</div>
		</div>

		<ul class="flex flex-col gap-0.5">
			{#each controller.groups as g (g.name)}
				<li class="hover:bg-muted/50 flex items-center gap-2 pr-1">
					<Button
						variant="ghost"
						size="icon-xs"
						title={controller.isHidden(g.name) ? 'Show' : 'Hide'}
						aria-label={`${controller.isHidden(g.name) ? 'Show' : 'Hide'} layer ${layerName(g.name)}`}
						onclick={() => controller.toggleGroupVisible(g.name)}
					>
						{#if controller.isHidden(g.name)}<EyeOff class="size-3.5" />{:else}<Eye
								class="size-3.5"
							/>{/if}
					</Button>
					<input
						type="color"
						class="size-4 shrink-0 cursor-pointer border-0 bg-transparent p-0"
						value={controller.groupColorHex(g.name)}
						title="Colour"
						aria-label={`Colour of layer ${layerName(g.name)}`}
						onchange={(e) => controller.setGroupColor(g.name, e.currentTarget.value)}
					/>
					<span
						class={cn(
							'flex-1 truncate text-xs',
							controller.isHidden(g.name) && 'text-muted-foreground line-through',
						)}
						title={layerName(g.name)}
					>
						{layerName(g.name)}
					</span>
					<span class="text-muted-foreground text-xs tabular-nums">{g.count}</span>
				</li>
			{/each}
		</ul>
	</div>
</SidebarSection>
