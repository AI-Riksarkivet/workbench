<script lang="ts" module>
	const ITEM = Symbol('fit-item');

	/** The item drawing this, read while a component starts: whether it has given up its words for its icon. */
	export function useItem(): { readonly iconic: boolean } {
		return getContext<{ iconic: boolean } | undefined>(ITEM) ?? { iconic: false };
	}
</script>

<script lang="ts">
	/**
	 * One item of a panel's toolbar line or footer, and what it gives up when the row is too narrow (`fit.ts`): its
	 * `steps`, each a kind and a priority, `kind:priority[:floor]`. What it draws reads the attributes the steps set:
	 * `data-fit-word` is the words an `icon` step takes away (the control keeps its accessible name, and a `FitTip`
	 * shows the words on hover and focus), `data-fit-long` and `data-fit-short` the wordings a `short` step swaps, and an
	 * item gone (`more`, `hide`) is drawn by whatever holds its copy (the More menu, the Filters popover) from
	 * `folded(id)`. An item that may `truncate` shrinks with the row down to its floor, or to its own width where that is
	 * less. What an item draws must not depend on the row's width (`fit.svelte.ts`).
	 */
	import { getContext, setContext, type Snippet } from 'svelte';
	import { flags, parseSteps } from './fit.ts';
	import { useFit } from './fit.svelte.ts';

	let {
		id,
		steps,
		class: className = '',
		children,
	}: { id: string; steps: string; class?: string; children: Snippet } = $props();

	const fit = useFit();
	const parsed = $derived(parseSteps(steps));
	const stage = $derived(Math.min(fit?.stage(id) ?? 0, parsed.length));
	const drawn = $derived(flags(parsed, stage));
	/** The least width a truncating item keeps: the floor of the last `truncate` it took, its first's until it took one,
	 *  or its own width where that is less (`fitRow`). */
	const floor = $derived.by(() => {
		const declared = (
			parsed.slice(0, stage).findLast((s) => s.kind === 'truncate') ??
			parsed.find((s) => s.kind === 'truncate')
		)?.floor;
		return declared === undefined ? null : Math.min(declared, fit?.floor(id) ?? declared);
	});

	setContext(ITEM, {
		get iconic() {
			return drawn.iconic;
		},
	});
</script>

<div
	data-fit={steps}
	data-fit-id={id}
	data-fit-iconic={drawn.iconic || undefined}
	data-fit-shortened={drawn.shortened || undefined}
	data-fit-gone={drawn.gone || undefined}
	class={['flex items-center gap-1', floor === null ? 'shrink-0' : 'min-w-0 shrink', className]}
	style:min-width={floor === null ? undefined : `${floor}px`}
>
	{@render children()}
</div>
