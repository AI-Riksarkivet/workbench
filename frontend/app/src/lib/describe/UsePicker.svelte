<script lang="ts">
	/**
	 * What a column, or a table, is used as, picked where it stands. With a role being answered (`picking.role`) that
	 * could take it, one press takes it or gives it up; else a press opens every role it could play, each ticked where it
	 * does. The offers are the form's own (`form.ts` `offersAt`), so nothing is offered here that the list of roles does
	 * not offer.
	 */
	import { Checkbox } from '@ui-kit/core/checkbox';
	import * as Popover from '@ui-kit/core/popover';
	import type { Snippet } from 'svelte';
	import type { ClassValue } from 'svelte/elements';
	import type { Offer } from './form.ts';
	import type { Picking } from './picking.ts';

	let {
		picking,
		table,
		column = null,
		class: className = '',
		children,
	}: {
		picking: Picking;
		table: string;
		/** Null picks the table's own role. */
		column?: string | null;
		class?: ClassValue;
		children?: Snippet;
	} = $props();

	const offers = $derived(picking.offers(table, column));
	const direct = $derived(offers.find((offer) => offer.field.path === picking.role?.path) ?? null);
	const taken = $derived(offers.filter((offer) => offer.on).map((offer) => titled(offer)));
	const what = $derived(column === null ? table : `${table}.${column}`);

	function titled(offer: Offer): string {
		return offer.label === null ? offer.field.title : `${offer.field.title} (${offer.label})`;
	}
	/** A required role is given up only for another, so its own tick is not the way out. */
	const fixed = (offer: Offer): boolean =>
		offer.on && offer.field.kind === 'one' && offer.field.required;
</script>

{#if direct}
	<button
		type="button"
		class={className}
		data-use={what}
		aria-pressed={direct.on}
		aria-label="{direct.field.title}: {what}"
		onclick={() => picking.take(direct)}>{@render children?.()}</button
	>
{:else if offers.length > 0}
	<Popover.Root>
		<Popover.Trigger
			class={className}
			data-use={what}
			aria-label="Use {what} as{taken.length > 0 ? `, now ${taken.join(', ')}` : ''}"
			>{@render children?.()}</Popover.Trigger
		>
		<Popover.Content class="w-72 p-0" align="start" sideOffset={2}>
			<p class="border-border border-b px-3 py-2 text-xs">
				Use <span class="font-mono break-all">{what}</span> as
			</p>
			<ul class="max-h-72 overflow-y-auto py-1" aria-label="Roles for {what}">
				{#each offers as offer (`${offer.field.path} ${offer.option}`)}
					<li>
						<label
							class="hover:bg-accent flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs has-disabled:cursor-default"
						>
							<Checkbox
								checked={offer.on}
								disabled={fixed(offer)}
								onCheckedChange={() => picking.take(offer)}
							/>
							<span class="min-w-0 flex-1">{titled(offer)}</span>
							{#if offer.field.kind !== 'many' && offer.field.value !== null && !offer.on && offer.field.places[0]}
								<!-- A role that takes one: picking it here takes it from the column that holds it. -->
								<span class="text-muted-foreground truncate text-[11px]"
									>now {offer.field.places[0].column ?? offer.field.places[0].table}</span
								>
							{/if}
						</label>
					</li>
				{/each}
			</ul>
		</Popover.Content>
	</Popover.Root>
{/if}
