<script lang="ts">
	// Consensus v1's merge step, as a surface: one card per replica group, the manager PICKS the
	// canonical replica — never blends them. Renders only when replica groups exist. The pick is
	// server-gated (can_manage) and server-validated (accepted members only, refused once
	// provenance freezes); a refusal here is the SERVER's 403/409, surfaced verbatim.
	import { Badge } from '@ui-kit/core/badge';
	import { Button } from '@ui-kit/core/button';
	import { Card } from '@ui-kit/core/card';

	import { adjudicate, clearAdjudication, pageTasks } from '#lib/api/projects.api.ts';
	import PersonName from '#lib/identity/PersonName.svelte';
	import { counted } from '#lib/words.ts';
	import { personName } from '#lib/identity/people.ts';
	import StateWord from './StateWord.svelte';
	import type { Adjudication, People, TaskDetail } from '#lib/api/projects.types.ts';

	let {
		projectId,
		adjudications,
		people = {},
		mayManage = true,
		onchanged,
	}: {
		projectId: string;
		adjudications: Record<string, Adjudication>;
		/** The names of who picked, as the project's read answers them; its replicas' own read names who submitted. */
		people?: People;
		/** Whether the READER holds `can_manage`: picking the canonical replica is a manager's. */
		mayManage?: boolean;
		/** Fired after a successful pick so the page refetches ONE snapshot. */
		onchanged: () => void;
	} = $props();

	// The project's replicas, a page of them in item order, so each group's members are read together.
	const REPLICA_PAGE = 200;
	const read = $derived(
		pageTasks({ projectId, filter: 'replicas=true&sort=item', limit: REPLICA_PAGE }),
	);
	const listing = $derived(read.current?.ok ? read.current.data : null);
	const tasks = $derived<TaskDetail[]>(listing?.details ?? []);

	const groups = $derived.by(() => {
		const byGroup = new Map<string, TaskDetail[]>();
		for (const task of tasks) {
			if (!task.replica_of) continue;
			const members = byGroup.get(task.replica_of) ?? [];
			members.push(task);
			byGroup.set(task.replica_of, members);
		}
		return [...byGroup.entries()]
			.map(([group, members]) => ({
				group,
				members: members.toSorted((a, b) => a.task_id.localeCompare(b.task_id)),
			}))
			.toSorted((a, b) => a.group.localeCompare(b.group));
	});

	let busy = $state<string | null>(null); // the group being picked
	let notice = $state('');

	async function pick(group: string, taskId: string): Promise<void> {
		if (busy) return;
		busy = group;
		notice = '';
		const result = await adjudicate({ projectId, groupId: group, taskId });
		busy = null;
		if (result.ok) {
			void read.refresh();
			onchanged();
			return;
		}
		notice = result.detail;
	}

	async function withdraw(group: string): Promise<void> {
		if (busy) return;
		busy = group;
		notice = '';
		const result = await clearAdjudication({ projectId, groupId: group });
		busy = null;
		if (result.ok) {
			void read.refresh();
			onchanged();
			return;
		}
		notice = result.detail;
	}

	function replicaK(taskId: string): string {
		return /-r(\d+)$/.exec(taskId)?.[1] ?? taskId;
	}
</script>

{#if groups.length > 0}
	<Card class="flex flex-col gap-3 p-4" data-testid="adjudication-panel">
		<div>
			<h3 class="text-lg">Adjudication</h3>
			<p class="text-muted-foreground text-xs">
				Pick the canonical replica per group: the pick is kept on the project with your name. Every
				copy still publishes, and the published table does not say which was picked. Only accepted
				work can be canonical.
			</p>
		</div>
		{#if notice}
			<p class="text-destructive text-xs">{notice}</p>
		{/if}
		{#if (listing?.matched ?? 0) > tasks.length}
			<p class="text-warning-ink text-xs" role="status">
				Shown here, in item order: the first {tasks.length.toLocaleString()} of {counted(
					listing?.matched ?? 0,
					'copy',
					'copies',
				)}.
			</p>
		{/if}
		{#each groups as { group, members } (group)}
			{@const current = adjudications[group]}
			<div class="flex flex-col gap-1.5 border-t pt-2 first:border-t-0 first:pt-0">
				<span class="text-muted-foreground font-mono text-xs" title="The copies of item {group}"
					>{group}</span
				>
				{#each members as member (member.task_id)}
					{@const isCanonical = current?.task_id === member.task_id}
					<div class="flex items-center gap-2 text-xs">
						<span class="font-mono">r{replicaK(member.task_id)}</span>
						<StateWord state={member.state} />
						{#if member.submitted_by}
							<span class="text-muted-foreground"
								><PersonName principal={member.submitted_by} people={listing?.people} /></span
							>
						{/if}
						{#if isCanonical}
							{#if member.state === 'accepted'}
								<Badge
									title="the manager's canonical pick — picked by {personName(current?.by, people)}"
									>Canonical</Badge
								>
							{:else}
								<!-- The pick's target left `accepted` since it was made. The server voids it on
								     the state report and the publish refuses it regardless — this names the
								     window honestly instead of rendering a confident chip. -->
								<Badge
									variant="destructive"
									title="picked by {personName(
										current?.by,
										people,
									)}, but this replica is no longer accepted — withdraw or re-pick"
								>
									Stale pick
								</Badge>
							{/if}
							{#if mayManage}
								<Button
									variant="ghost"
									size="sm"
									class="ml-auto h-6 px-2 text-xs"
									disabled={busy !== null}
									title="withdraw this group's pick"
									onclick={() => void withdraw(group)}
								>
									Withdraw
								</Button>
							{/if}
						{:else if member.state === 'accepted' && mayManage}
							<Button
								variant="secondary"
								size="sm"
								class="ml-auto h-6 px-2 text-xs"
								disabled={busy !== null}
								onclick={() => void pick(group, member.task_id)}
							>
								{current ? 'Re-pick' : 'Pick'}
							</Button>
						{/if}
					</div>
				{/each}
			</div>
		{/each}
	</Card>
{/if}
