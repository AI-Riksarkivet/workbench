<script lang="ts">
	/**
	 * The dataset's tables and their columns, for writing a query by: a table unfolds to its columns, each with its type,
	 * and pressing a name puts it in the query as SQL takes it (`quoted`). A column that holds media is listed and cannot
	 * be pressed, with why.
	 */
	import { ChevronRight, Table2 } from '@lucide/svelte';
	import * as Collapsible from '@ui-kit/core/collapsible';
	import { schemaKind } from '#lib/explore/pane-capabilities.ts';
	import { kindIcon } from '#lib/plain/column-icons.ts';
	import { answerable, quoted, type QueryTable } from './sql-text.ts';

	let { tables, oninsert }: { tables: readonly QueryTable[]; oninsert: (name: string) => void } =
		$props();

	const sorted = $derived([...tables].sort((a, b) => (a.name < b.name ? -1 : 1)));
	const ROW =
		'hover:bg-accent focus-visible:ring-ring flex h-7 w-full min-w-0 items-center gap-1.5 px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset';
</script>

<ul class="py-1 text-xs" aria-label="Tables">
	{#each sorted as table (table.name)}
		<li>
			<!-- A few tables are shown whole; of many, each is unfolded as it is needed. -->
			<Collapsible.Root open={sorted.length <= 3}>
				<div class="flex min-w-0 items-center">
					<Collapsible.Trigger
						class="text-muted-foreground hover:text-foreground focus-visible:ring-ring group/fold flex size-7 shrink-0 items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-inset"
						aria-label="Columns of {table.name}"
					>
						<ChevronRight
							class="size-3.5 transition-transform duration-(--duration-fast) group-data-[state=open]/fold:rotate-90"
						/>
					</Collapsible.Trigger>
					<button
						type="button"
						class={[ROW, 'pl-0']}
						title="Put {table.name} in the query"
						onclick={() => oninsert(quoted(table.name))}
					>
						<Table2 class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
						<span class="text-foreground truncate font-medium">{table.name}</span>
						<span class="text-muted-foreground ml-auto shrink-0 pl-2 tabular-nums"
							>{table.row_count.toLocaleString()}<span class="sr-only"> rows</span></span
						>
					</button>
				</div>
				<Collapsible.Content>
					<ul aria-label="Columns of {table.name}">
						{#each table.columns as column (column.name)}
							{@const Icon = kindIcon(schemaKind(column))}
							{@const held = answerable(column)}
							<li>
								<button
									type="button"
									class={[ROW, 'pl-8 aria-disabled:cursor-not-allowed aria-disabled:opacity-55']}
									aria-disabled={!held}
									title={held
										? `${column.name} · ${column.arrow_type}`
										: `${column.name} holds media, which a query does not read`}
									onclick={() => held && oninsert(quoted(column.name))}
								>
									<Icon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
									<span class="truncate">{column.name}</span>
									<span
										class="text-muted-foreground ml-auto max-w-[45%] shrink truncate pl-2 font-mono text-[11px]"
										>{held ? column.arrow_type : 'media'}</span
									>
								</button>
							</li>
						{/each}
					</ul>
				</Collapsible.Content>
			</Collapsible.Root>
		</li>
	{/each}
</ul>
