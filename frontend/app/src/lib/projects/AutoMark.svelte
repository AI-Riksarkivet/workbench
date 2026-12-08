<script lang="ts">
	/** The mark of an item a project's automatic acceptance took (ADR 0031): accepted by a model with no person, or drawn
	 *  for a person's check of that, and what the check found; its title names the models. Nothing for an item a person
	 *  decided, or one reopened into people's work. */
	import { Badge } from '@riksarkivet/ui/badge';
	import { autoMark } from './auto-accept.ts';
	import type { TaskDetail } from '#lib/api/projects.types.ts';

	let { acceptance }: { acceptance: TaskDetail['auto_acceptance'] } = $props();

	const mark = $derived(autoMark(acceptance));
</script>

{#if mark}
	<Badge
		variant="outline"
		title={acceptance?.models.map((m) => [m.model, m.version].filter(Boolean).join(' ')).join(', ')}
		data-testid="auto-accepted">{mark}</Badge
	>
{/if}
