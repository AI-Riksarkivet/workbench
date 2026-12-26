<script lang="ts" generics="R extends OutlineRow & { readonly name: string }">
	// Whether a class with others under it is itself a label, or only holds them.
	import { Checkbox } from '@ui-kit/core/checkbox';
	import { under, type OutlineRow } from './class-outline.ts';

	let {
		rows,
		i,
		onchange,
	}: { rows: readonly R[]; i: number; onchange: (rows: readonly R[]) => void } = $props();
</script>

{#if under(rows, i) > 0}
	<label
		class="text-muted-foreground flex shrink-0 items-center gap-1 text-xs"
		title="Only groups the ones under it"
	>
		<Checkbox
			bind:checked={
				() => rows[i]?.group ?? false,
				(group) => onchange(rows.map((row, at) => (at === i ? { ...row, group } : row)))
			}
			aria-label="{rows[i]?.name.trim() || 'It'} only groups the ones under it"
			class="size-3"
		/>
		only a group
	</label>
{/if}
