<script lang="ts">
	/**
	 * What a field is, as marks: its table's key, a reference to another table, a vector, a blob, an index on it. Each is
	 * an icon that says its word to a screen reader and shows it, whole, as the design system's tooltip. The marks are no
	 * tab stops: the list says each in words, for a reader without a pointer.
	 */
	import {
		AlertTriangle,
		Binary,
		FileImage,
		KeyRound,
		Link2,
		ShieldAlert,
		Zap,
	} from '@lucide/svelte';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import type { DatasetSchema, SchemaField, SchemaTable } from '#lib/api/datasets.api.ts';
	import type { IconComponent } from '#lib/shell/nav-config.ts';
	import { coverage, indexKind, isKey, referencesOf } from './words.ts';

	let {
		schema,
		table,
		field,
		faults = [],
	}: {
		schema: Pick<DatasetSchema, 'connections'>;
		table: SchemaTable;
		field: SchemaField;
		/** What the last check found wrong with its values, each a sentence. */
		faults?: readonly string[];
	} = $props();

	interface Mark {
		id: string;
		text: string;
		icon: IconComponent;
		tone: string;
	}

	const marks = $derived.by((): Mark[] => {
		const out: Mark[] = [];
		const quiet = 'text-muted-foreground';
		if (isKey(table, field.name))
			out.push({ id: 'key', text: 'Part of the key', icon: KeyRound, tone: 'text-primary' });
		for (const { connection, column } of referencesOf(schema, table.name, field.name))
			out.push({
				id: `to-${connection.references}-${column}`,
				text: `Names ${connection.references}.${column}${connection.suggested ? ', suggested' : ''}`,
				icon: Link2,
				tone: 'text-primary',
			});
		if (field.is_blob)
			out.push({ id: 'blob', text: 'Holds files (a blob)', icon: FileImage, tone: quiet });
		if (field.vector_dim !== null)
			out.push({
				id: 'vector',
				text: `A vector of ${field.vector_dim} numbers`,
				icon: Binary,
				tone: quiet,
			});
		for (const index of table.indexes.filter((i) => i.columns.includes(field.name))) {
			const behind = coverage(index);
			out.push({
				id: `index-${index.name}`,
				text:
					behind === null ? `${indexKind(index)} index` : `${indexKind(index)} index. ${behind}`,
				icon: behind === null ? Zap : AlertTriangle,
				tone: behind === null ? quiet : 'text-warning',
			});
		}
		if (faults.length > 0)
			out.push({
				id: 'faults',
				text: `${faults.join('. ')}.`,
				icon: ShieldAlert,
				tone: 'text-destructive',
			});
		return out;
	});
</script>

{#if marks.length > 0}
	<span class="relative flex shrink-0 items-center gap-1">
		{#each marks as mark (mark.id)}
			<Tooltip.Root>
				<Tooltip.Trigger tabindex={-1}>
					{#snippet child({ props })}
						<span {...props} class={['inline-flex cursor-default', mark.tone]}>
							<mark.icon class="size-3" aria-hidden="true" />
							<span class="sr-only">{mark.text}</span>
						</span>
					{/snippet}
				</Tooltip.Trigger>
				<Tooltip.Content class="max-w-72 text-xs">{mark.text}</Tooltip.Content>
			</Tooltip.Root>
		{/each}
	</span>
{/if}
