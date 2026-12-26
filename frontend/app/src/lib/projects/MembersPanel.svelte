<script lang="ts">
	// Who may do what on this project. The rungs already existed in the model, concentric and
	// directly assignable — what did not exist was any way to grant one, so a project's creator got
	// `owner` at create and nobody else could be added. Every collaborative project therefore needed
	// someone with direct store access, which is the shape where people end up sharing an account.
	//
	// `can_manage`-gated server-side on READ as well as write: who has access to a thing names the
	// people worth phishing.
	import { UserPlus } from '@lucide/svelte';
	import { Badge } from '@ui-kit/core/badge';
	import { Button } from '@ui-kit/core/button';
	import { HoldToConfirm } from '@ui-kit/core/hold-to-confirm';
	import Subject from '#lib/identity/Subject.svelte';
	import { Input } from '@ui-kit/core/input';
	import { Select } from '@ui-kit/core/select';

	import {
		fetchCandidates,
		fetchMembers,
		grantMember,
		revokeMember,
	} from '#lib/api/projects.api.ts';
	import PersonName from '#lib/identity/PersonName.svelte';
	import { roleLabel } from './presentation.ts';
	import { shortPrincipal } from '#lib/identity/subject.ts';
	import type { People } from '#lib/api/projects.types.ts';

	let { projectId }: { projectId: string } = $props();

	let members = $state<{ user: string; relation: string }[]>([]);
	/** The members' names, where the annotator keeps one (`people.ts`). */
	let people = $state<People>({});
	/** Supplied by the SERVER so this never keeps a second copy of the model's ladder. */
	let grantable = $state<string[]>([]);
	/** The deployment runs with authorization off: everyone holds every role, so there is no one to list or grant. */
	let authorizationOff = $state(false);
	let loaded = $state(false);
	/** The READ failed — there is no list to show, so the error replaces it. */
	let loadError = $state('');
	/** A grant or revoke failed — the list is still valid and must STAY, with the refusal beside it.
	 *
	 *  One `error` for both conflated them: a refused revoke hid the very list the manager needs to
	 *  act on the refusal ("grant another owner first" is impossible if you cannot see who there is).
	 *  Caught by the e2e, not by looking. */
	let actionError = $state('');
	let who = $state('');
	let rung = $state('annotator');
	let busy = $state(false);
	/** The people offered by name: those the annotator knows who hold a role on a project of this organisation the
	 *  manager manages (`member_candidates`), read once the list is shown. Anyone else is granted by principal. */
	const candidatesRead = $derived(
		loaded && !loadError && !authorizationOff ? fetchCandidates({ projectId }) : null,
	);
	const offered = $derived(candidatesRead?.current?.ok ? candidatesRead.current.data.people : []);
	const incomplete = $derived(
		candidatesRead?.current?.ok ? candidatesRead.current.data.truncated : false,
	);

	async function load(): Promise<void> {
		const result = await fetchMembers({ projectId });
		loaded = true;
		if (!result.ok) {
			// The server's words. A 403 here means the viewer is not a manager, which is a different
			// thing from "this project has no members" and must not render as an empty list.
			loadError = result.detail;
			return;
		}
		loadError = '';
		members = result.data.members;
		people = result.data.people;
		grantable = result.data.grantable;
		authorizationOff = result.data.authorization_off;
		if (grantable.length > 0 && !grantable.includes(rung)) rung = grantable[0]!;
	}

	async function grant(): Promise<void> {
		if (busy || !who.trim()) return;
		busy = true;
		const user = who.trim();
		const result = await grantMember({ projectId, user, relation: rung });
		busy = false;
		if (result.ok) {
			delete revoked[grantKey(user, rung)];
			members = result.data.members;
			people = result.data.people;
			who = '';
			actionError = '';
		} else actionError = result.detail;
	}

	/** Each grant's revoke control's done state, by person and role. A key is dropped once its revoke is answered, refused
	 *  or done, so a role granted again offers a fresh control. */
	const revoked = $state<Record<string, boolean>>({});
	// NUL cannot occur in a principal or a relation, so no two pairs join to one key ("x"+"reviewer", "xre"+"viewer").
	const grantKey = (user: string, relation: string): string => `${user}\u0000${relation}`;
	async function revoke(user: string, relation: string): Promise<void> {
		const key = grantKey(user, relation);
		if (busy) {
			delete revoked[key];
			return;
		}
		busy = true;
		const result = await revokeMember({ projectId, user, relation });
		busy = false;
		// The refusal that matters arrives here: removing the last owner/manager is a named 409, not
		// a silent no-op, because a project nobody can administer cannot be undone from inside.
		delete revoked[key];
		if (result.ok) {
			members = result.data.members;
			people = result.data.people;
			actionError = '';
		} else actionError = result.detail;
	}
</script>

<section class="flex flex-col gap-2" data-testid="members-panel">
	<div class="flex items-center gap-2">
		<h3 class="text-lg">Access</h3>
		{#if !loaded}
			<Button variant="ghost" size="sm" data-testid="load-members" onclick={() => void load()}>
				Show who has access
			</Button>
		{/if}
	</div>

	{#if loadError || actionError}
		<p class="text-destructive text-sm" data-testid="members-error">{loadError || actionError}</p>
	{/if}

	<!-- Gated on the LOAD only. A refused action leaves the list intact, because acting on the
	     refusal ("grant another owner first") requires seeing who there is. -->
	{#if loaded && !loadError && authorizationOff}
		<p class="text-muted-foreground text-sm" data-testid="members-authorization-off">
			Authorization is off in this deployment, so everyone holds every role on this project: there
			is nobody to list, and no role to grant or revoke.
		</p>
	{:else if loaded && !loadError}
		<ul class="flex flex-col gap-1">
			{#each members as m (m.user + m.relation)}
				{@const principal = m.user.replace(/^user:/, '')}
				{@const called = people[principal] ?? shortPrincipal(principal)}
				<li class="flex items-center gap-2 text-sm" data-testid="member-row">
					<!-- By the name the annotator keeps from their own token (they signed in or wrote here); someone
					     granted who has not signed in yet is their principal, shortened by `Subject`, the full value its
					     tooltip, which a revoke sends back. -->
					{#if people[principal]}
						<PersonName {principal} {people} />
					{:else}
						<Subject value={m.user} class="text-xs" />
						<span class="text-muted-foreground text-xs" data-testid="member-not-signed-in"
							>has not signed in here yet</span
						>
					{/if}
					<Badge variant="outline">{roleLabel(m.relation)}</Badge>
					<!-- Held to confirm, or pressed twice: no single click takes a person's role away. -->
					<HoldToConfirm
						variant="destructive"
						size="sm"
						class="ml-auto"
						label="Revoke"
						howTo="{m.relation} from {called}: hold, or press twice"
						armedName="Press again — revoke {m.relation} from {called}"
						confirmedLabel="Revoked"
						disabled={busy}
						data-testid="revoke-member"
						title="Revoke {m.relation} from {called}"
						bind:confirmed={
							() => revoked[grantKey(m.user, m.relation)] ?? false,
							(v) => (revoked[grantKey(m.user, m.relation)] = v)
						}
						onConfirm={() => void revoke(m.user, m.relation)}
					/>
				</li>
			{:else}
				<li class="text-muted-foreground text-sm">No direct grants yet.</li>
			{/each}
		</ul>

		<form
			class="flex flex-wrap items-center gap-2"
			onsubmit={(e) => {
				e.preventDefault();
				void grant();
			}}
		>
			{#if offered.length > 0}
				<Select
					bind:value={who}
					ariaLabel="Person to grant"
					options={[
						{ value: '', label: 'Choose a person…' },
						...offered.map((c) => ({ value: c.principal, label: c.name })),
					]}
				/>
			{/if}
			<Input
				bind:value={who}
				placeholder={offered.length > 0
					? 'or their principal (idp~user id)'
					: 'their principal (idp~user id)'}
				aria-label="Principal to grant"
				class="w-56"
			/>
			<Select
				bind:value={rung}
				ariaLabel="Role to grant"
				options={grantable.map((g) => ({ value: g, label: roleLabel(g) }))}
			/>
			<Button type="submit" disabled={busy || !who.trim()} data-testid="grant-member">
				<UserPlus class="size-3.5" /> Grant
			</Button>
		</form>
		<!-- Said out loud: a tenant admin reaches this project through `admin from tenant`, is not a
		     direct grant, and cannot be revoked here. Listing them with a remove button that cannot
		     work would be worse than not listing them. -->
		{#if incomplete}
			<p class="text-muted-foreground text-xs" data-testid="candidates-incomplete">
				Not everyone you could grant is listed: type a principal if the person is not listed.
			</p>
		{/if}
		<p class="text-muted-foreground text-xs">
			Direct grants only. An organisation's admins own every project of it, and are managed with the
			organisation.
		</p>
	{/if}
</section>
