<script lang="ts">
	/**
	 * A node's name, given as the value of a query's `$name`: found by the graph's own search as it is typed, and written as
	 * the graph holds it, which is what the query compares it with. The node open in the Graph panel is offered first, and
	 * what is typed is offered as it is, for a name the search does not find. A name typed whole is given as the box is left.
	 * Any other left there is no value until it is taken, whatever the value was before, and is offered when the box opens
	 * again; Escape clears it, and leaves the value.
	 */
	import * as Combobox from '@ui-kit/core/combobox';
	import { graphMatches } from '#lib/api/graph.api.ts';
	import { reading } from '#lib/api/reading.ts';
	import { failureText } from '#lib/failure.ts';
	import { graphExplorer } from '#lib/graph/graph-explorer.svelte.ts';

	let {
		dataset,
		node,
		name,
		value,
		lacks,
		ongive,
	}: {
		dataset: string;
		/** The node type it is a name of. */
		node: string;
		name: string;
		value: string;
		/** The id of what says that it has to be given; undefined where it does not. */
		lacks: string | undefined;
		ongive: (value: string) => void;
	} = $props();

	let open = $state(false);
	let term = $state('');
	const typed = $derived(term.trim());
	/** What is searched for: what is typed, once the keys rest. */
	let asked = $state('');
	$effect(() => {
		const next = typed;
		const timer = setTimeout(() => (asked = next), 250);
		return () => clearTimeout(timer);
	});
	const search = $derived(
		asked.length < 2 ? null : graphMatches({ dataset, at: reading.at(dataset), q: asked }),
	);

	const isOne = (id: string | null): boolean => id?.startsWith(`${node}:`) ?? false;
	const names = $derived.by((): string[] => {
		const { selectedId, detail } = graphExplorer;
		const found =
			search === null
				? isOne(selectedId) && detail?.entity
					? [detail.entity.name]
					: []
				: (search.current?.matches ?? [])
						.filter(({ entity_id }) => isOne(entity_id))
						.map((match) => match.name);
		return [...new Set(found)];
	});
	/** Whether the names listed are those of what is typed. Until then it is not offered as it is: Enter would take it for a
	 *  name still on its way. */
	const searched = $derived(
		typed === asked && (search === null || search.current !== undefined || Boolean(search.error)),
	);
	/** What was typed as the box last closed, and is no name it listed. */
	let left = $state('');
	/** What is offered as it is typed, or was; empty where nothing is, or the names hold it. */
	const own = $derived.by((): string => {
		const said = typed === '' ? left : searched ? typed : '';
		return names.includes(said) ? '' : said;
	});

	function give(chosen: string): void {
		ongive(chosen);
		open = false;
		term = left = '';
	}
	/** The box is left, which is before what was pressed outside it is done: Run then asks with a name typed whole, and for
	 *  one where it is not. */
	function leave({ currentTarget, relatedTarget }: FocusEvent): void {
		if (typed === '' || (currentTarget as Node).contains(relatedTarget as Node | null)) return;
		ongive(names.includes(typed) ? typed : '');
	}
	function closed(): void {
		if (names.includes(typed)) return give(typed);
		left = typed || left;
		term = '';
	}
</script>

<Combobox.Root bind:open onOpenChange={(opened) => opened || closed()}>
	<Combobox.Trigger
		size="xs"
		class="w-full min-w-0"
		aria-label="Value of ${name}: {value}"
		aria-invalid={lacks !== undefined || undefined}
		aria-describedby={lacks}
	>
		{#if value === ''}<span class="text-muted-foreground">Which {node}?</span>{:else}{value}{/if}
	</Combobox.Trigger>
	<Combobox.Content
		size="xs"
		shouldFilter={false}
		label="Search {node} by name"
		noun={{ one: 'name', other: 'names' }}
		onEscapeKeydown={() => (term = '')}
		onfocusout={leave}
	>
		<Combobox.Input bind:value={term} placeholder="Search {node} by name…" />
		{#if names.length === 0 && own === ''}
			<Combobox.Empty
				>{typed === '' ? 'Type two letters of its name.' : 'Searching…'}</Combobox.Empty
			>
		{/if}
		<Combobox.List aria-label="Names">
			{#each names as each (each)}
				<Combobox.Item value={`name:${each}`} onSelect={() => give(each)}>
					<span class="truncate">{each}</span>
				</Combobox.Item>
			{/each}
			{#if own !== ''}
				<Combobox.Item value={`use:${own}`} onSelect={() => give(own)}>
					Use “{own}”
				</Combobox.Item>
			{/if}
		</Combobox.List>
		{#if search?.error}
			<p class="text-destructive-ink px-3 py-2 text-xs" role="alert">
				The names could not be searched. {failureText(search.error)}
			</p>
		{/if}
	</Combobox.Content>
</Combobox.Root>
