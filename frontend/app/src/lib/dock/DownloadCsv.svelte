<script lang="ts">
	/**
	 * A panel's "Download CSV", in its toolbar's More: the rows it lists as a file, made in the browser from what the
	 * panel holds (`#lib/csv.ts`), so nothing is asked of a service. It is downloaded by the window the panel is drawn in,
	 * a popped-out panel's own.
	 */
	import { Download } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import { download } from '#lib/csv.ts';

	let {
		count,
		file,
	}: {
		/** How many rows the panel lists. */
		count: number;
		/** The file's name and text, made when it is asked for. */
		file: () => { name: string; text: string };
	} = $props();

	function save(event: MouseEvent & { currentTarget: HTMLElement }): void {
		const { name, text } = file();
		download(event.currentTarget.ownerDocument, name, text);
	}
</script>

{#if count === 0}
	<GatedAction allowed={false} action="Download CSV" reason="No row is listed to download.">
		<Button variant="ghost" size="xs"><Download /> Download CSV</Button>
	</GatedAction>
{:else}
	<Tooltip.Provider>
		<Tooltip.Root>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					<Button {...props} variant="ghost" size="xs" onclick={save}>
						<Download /> Download CSV
					</Button>
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Content side="left" class="max-w-xs text-xs">
				The {count === 1 ? 'row' : `${count.toLocaleString()} rows`} listed here, as shown. A text beginning
				with =, +, - or @ gets an apostrophe before it, so that a spreadsheet does not run it.
			</Tooltip.Content>
		</Tooltip.Root>
	</Tooltip.Provider>
{/if}
