<script lang="ts" generics="R extends OutlineRow & { readonly name: string }">
	// What may be done with a class in a list of them being edited: put under another or taken out from under one, by its
	// menu, and removed: by one press where none stands under it, else from the menu and with them, once that is confirmed.
	import { tick } from 'svelte';
	import { EllipsisVertical, X } from '@lucide/svelte';
	import * as AlertDialog from '@ui-kit/core/alert-dialog';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import {
		levelOf,
		mayStandUnder,
		parentOf,
		placeOut,
		placeUnder,
		putUnder,
		under,
		unnest,
		without,
		type OutlineRow,
	} from './class-outline.ts';

	let {
		rows,
		i,
		removable = true,
		onchange,
	}: {
		rows: readonly R[];
		i: number;
		/** Whether a class may be removed here. */
		removable?: boolean;
		onchange: (rows: readonly R[]) => void;
	} = $props();

	const said = (row: R | undefined): string => row?.name.trim() || 'an unnamed class';
	const name = $derived(said(rows[i]));
	const parent = $derived(parentOf(rows, i));
	const places = $derived(mayStandUnder(rows, i));
	const below = $derived(under(rows, i));
	const does = $derived(removable && below > 0 ? 'Move or remove' : 'Move');
	let asking = $state(false);
	let cancel = $state<HTMLButtonElement | null>(null);
	let here = $state<HTMLElement | null>(null);

	/** Row `at` of the list, once it is drawn as it now is. */
	const rowAt = (list: Element | null | undefined, at: number): Element | undefined =>
		list?.children[at];
	/** The keyboard goes on from the row that took the place of the one removed, or the one before where it was the last. */
	async function remove(): Promise<void> {
		const list = here?.closest('[data-class-rows]');
		const holder = list?.parentElement;
		const next = without(rows, i);
		onchange(next);
		await tick();
		const field = rowAt(list, Math.min(i, next.length - 1))?.querySelector<HTMLElement>(
			'[data-class-name]',
		);
		(field ?? holder?.querySelector<HTMLElement>('[data-class-add]'))?.focus();
	}

	/** Where the row stands once the menu that moved it closes: the focus goes there with it. */
	let moved: { list: Element | null | undefined; at: number } | null = null;
	function move(next: readonly R[], at: number): void {
		moved = { list: here?.closest('[data-class-rows]'), at };
		onchange(next);
	}
	function closed(event: Event): void {
		if (moved === null) return;
		const { list, at } = moved;
		moved = null;
		event.preventDefault();
		rowAt(list, at)?.querySelector<HTMLElement>('[data-class-menu]')?.focus();
	}
</script>

<span class="contents" bind:this={here}>
	{#if removable && below === 0}
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label="Remove {name}"
			title="Remove"
			onclick={() => void remove()}
		>
			<X />
		</Button>
	{/if}
	{#if parent >= 0 || places.length > 0 || (removable && below > 0)}
		<DropdownMenu.Root>
			<DropdownMenu.Trigger>
				{#snippet child({ props })}
					<Button
						{...props}
						variant="ghost"
						size="icon-xs"
						aria-label="{does} {name}"
						title={does}
						data-class-menu
					>
						<EllipsisVertical />
					</Button>
				{/snippet}
			</DropdownMenu.Trigger>
			<DropdownMenu.Content
				onCloseAutoFocus={closed}
				align="end"
				class="max-h-80 max-w-64 min-w-48 overflow-y-auto"
			>
				{#if parent >= 0}
					<DropdownMenu.Item onSelect={() => move(unnest(rows, i), placeOut(rows, i))}>
						<span class="truncate">Take out of {said(rows[parent])}</span>
					</DropdownMenu.Item>
				{/if}
				{#if places.length > 0}
					<DropdownMenu.Group>
						<DropdownMenu.Label>Put under</DropdownMenu.Label>
						{#each places as to (to)}
							<DropdownMenu.Item
								style="padding-left: {0.5 + levelOf(rows[to]) * 0.875}rem"
								onSelect={() => move(putUnder(rows, i, to), placeUnder(rows, i, to))}
							>
								<span class="truncate">{said(rows[to])}</span>
							</DropdownMenu.Item>
						{/each}
					</DropdownMenu.Group>
				{/if}
				{#if removable && below > 0}
					{#if parent >= 0 || places.length > 0}<DropdownMenu.Separator />{/if}
					<DropdownMenu.Item variant="destructive" onSelect={() => (asking = true)}>
						Remove
					</DropdownMenu.Item>
				{/if}
			</DropdownMenu.Content>
		</DropdownMenu.Root>
	{/if}
</span>

<AlertDialog.Root bind:open={asking}>
	<AlertDialog.Content
		onOpenAutoFocus={(event) => {
			// The careful answer is the one the focus starts on.
			event.preventDefault();
			cancel?.focus();
		}}
	>
		<AlertDialog.Title>Remove {name}?</AlertDialog.Title>
		<AlertDialog.Description>
			{below === 1
				? 'The class under it goes with it.'
				: `The ${below} classes under it go with it.`}
		</AlertDialog.Description>
		<div class="flex justify-end gap-2">
			<AlertDialog.Cancel bind:ref={cancel}>Cancel</AlertDialog.Cancel>
			<AlertDialog.Action
				class={buttonVariants({ variant: 'destructive' })}
				onclick={() => {
					asking = false;
					void remove();
				}}>Remove {below + 1} classes</AlertDialog.Action
			>
		</div>
	</AlertDialog.Content>
</AlertDialog.Root>
