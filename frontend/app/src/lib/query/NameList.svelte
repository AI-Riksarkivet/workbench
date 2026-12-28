<script lang="ts">
	/**
	 * What a query may name, for writing one by (`./scope.ts`): in SQL the dataset's tables, in Cypher the node types of its
	 * graph and the relationships between them, each unfolding to its columns with their types. Pressing a name puts it in
	 * the query as the language takes it there. A column no query can read is listed and cannot be pressed, with why.
	 */
	import { ChevronRight, CircleDot, MoveRight, Table2 } from '@lucide/svelte';
	import * as Collapsible from '@ui-kit/core/collapsible';
	import { MiddleTruncation } from '@ui-kit/core/middle-truncation';
	import { schemaKind } from '#lib/explore/pane-capabilities.ts';
	import { typeText } from '#lib/schema/words.ts';
	import { counted } from '#lib/words.ts';
	import { kindIcon } from '#lib/plain/column-icons.ts';
	import type { Nameable } from './scope.ts';

	let {
		held,
		oninsert,
	}: {
		held: readonly Nameable[];
		/** `of`: what a name that is a column's is one of. */
		oninsert: (name: string, of?: Nameable) => void;
	} = $props();

	const LISTS = [
		{ kind: 'table', heading: 'Tables', Icon: Table2 },
		{ kind: 'node', heading: 'Nodes', Icon: CircleDot },
		{ kind: 'relationship', heading: 'Relationships', Icon: MoveRight },
	] as const;
	const lists = $derived(
		LISTS.map((list) => ({ ...list, each: held.filter(({ kind }) => kind === list.kind) })).filter(
			({ each }) => each.length > 0,
		),
	);
	const ROW =
		'hover:bg-accent focus-visible:ring-ring flex min-h-7 w-full min-w-0 items-center gap-1.5 px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset';
</script>

{#each lists as { kind, heading, Icon, each: listed } (kind)}
	{#if lists.length > 1}
		<h3 class="text-muted-foreground px-2 pt-2.5 text-xs font-medium">{heading}</h3>
	{/if}
	<ul class="py-1 text-xs" aria-label={heading}>
		{#each listed as one (`${one.name} ${one.joins}`)}
			{@const { name, written, rows, joins, properties } = one}
			<li>
				<!-- A few are shown whole; of many, each is unfolded as it is needed. -->
				<Collapsible.Root open={held.length <= 3}>
					<div class="flex min-w-0 items-center">
						<Collapsible.Trigger
							class="text-muted-foreground hover:text-foreground focus-visible:ring-ring group/fold flex size-7 shrink-0 items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-inset"
							aria-label="Columns of {name}{joins === null ? '' : `, ${joins}`}"
						>
							<ChevronRight
								class="size-3.5 transition-transform duration-(--duration-fast) group-data-[state=open]/fold:rotate-90"
							/>
						</Collapsible.Trigger>
						<button
							type="button"
							class={[ROW, 'pl-0']}
							title="Put {written} in the query"
							onclick={() => oninsert(written)}
						>
							<Icon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
							<span class="min-w-0 flex-1 py-1">
								<!-- The button's own tooltip says the name whole. -->
								<MiddleTruncation
									text={name}
									title={undefined}
									class="text-foreground font-medium"
								/>
								{#if joins !== null}
									<span class="text-muted-foreground block truncate" title={joins}>{joins}</span>
								{/if}
							</span>
							<span class="text-muted-foreground ml-auto shrink-0 pl-2 tabular-nums"
								><span aria-hidden="true">{rows.toLocaleString()}</span><span class="sr-only"
									>{counted(rows, 'row')}</span
								></span
							>
						</button>
					</div>
					<Collapsible.Content>
						<ul aria-label="Columns of {name}">
							{#each properties as { column, written: named, unread } (column.name)}
								{@const KindIcon = kindIcon(schemaKind(column))}
								<li>
									<button
										type="button"
										class={[ROW, 'pl-8 aria-disabled:cursor-not-allowed aria-disabled:opacity-55']}
										aria-disabled={unread !== null}
										title="{column.name} {unread ?? `· ${column.arrow_type}`}"
										onclick={() => unread === null && oninsert(named, one)}
									>
										<KindIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
										<span class="truncate">{column.name}</span>
										<span class="text-muted-foreground ml-auto max-w-[45%] shrink truncate pl-2"
											>{typeText({
												vector_dim: null,
												...column,
												is_blob: column.is_blob === true,
											})}</span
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
{/each}
