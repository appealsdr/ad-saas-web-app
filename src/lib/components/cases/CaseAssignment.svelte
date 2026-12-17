<script lang="ts">
	/**
	 * "Assigned to" for a case + the reassign form. The assignee has full access to the case
	 * (onboarding, messages, files, status). Reassigning can add a note that tags the new person in
	 * the case chat; owners/admins can also create a new assistant right here.
	 */
	import { enhance } from '$app/forms';

	export let assignee: { contactId: string; name: string; isDefault: boolean } | null;
	export let contacts: { contactId: string; name: string; role: string | null }[];
	export let viewerContactId: string | null = null;
	export let canInvitePerson = false;
	export let successMessage: string | undefined = undefined;
	export let errorMessage: string | undefined = undefined;
	/** Runs after a successful change so the case and lists refresh. */
	export let onMutated: () => Promise<unknown>;

	let open = false;
	let saving = false;
	let choice = '';
	$: isNew = choice === '__new__';
	$: if (!open) choice = assignee?.contactId ?? '';
</script>

<div class="assign">
	<div class="assign-row">
		<span class="assign-label">Assigned to</span>
		<strong class="assign-name">
			{assignee ? assignee.name : 'Nobody'}
			{#if assignee?.contactId === viewerContactId}<span class="assign-tag">you</span>{/if}
			{#if assignee?.isDefault}<span class="assign-tag muted" title="Not assigned explicitly: the store's point of contact">default</span>{/if}
		</strong>
		<button type="button" class="btn btn-outline btn-sm" on:click={() => (open = !open)}>
			{open ? 'Close' : 'Reassign'}
		</button>
	</div>

	{#if successMessage && !open}<div class="alert alert-success assign-msg" role="status">{successMessage}</div>{/if}

	{#if open}
		<form
			method="POST"
			action="?/assign_case"
			class="assign-form"
			use:enhance={() => {
				saving = true;
				return async ({ result, update }) => {
					if (result.type === 'success') await onMutated();
					await update({ reset: false, invalidateAll: false });
					saving = false;
					if (result.type === 'success') open = false;
				};
			}}
		>
			<label class="assign-field">
				<span>Assign to</span>
				<select class="form-control" name="contactId" bind:value={choice} required>
					<option value="" disabled>Choose a person…</option>
					{#each contacts as c (c.contactId)}
						<option value={c.contactId}>
							{c.name}{c.role === 'assistant' ? ' (assistant)' : ''}{c.contactId === viewerContactId ? ' — you' : ''}
						</option>
					{/each}
					{#if canInvitePerson}<option value="__new__">＋ New person (assistant)…</option>{/if}
				</select>
			</label>

			{#if isNew}
				<div class="assign-new">
					<input class="form-control" name="firstName" placeholder="First name" autocomplete="off" />
					<input class="form-control" name="lastName" placeholder="Last name *" required autocomplete="off" />
					<input class="form-control" name="email" type="email" placeholder="Email *" required autocomplete="off" />
					<p class="assign-hint">
						They get an email to set their password. They will see only this store and the cases assigned to them.
					</p>
				</div>
			{/if}

			<label class="assign-field">
				<span>Note for them <em>(optional — posted in the case chat and tags them)</em></span>
				<textarea class="form-control" name="note" rows="2" maxlength="2000" placeholder="e.g. Please check the invoice dates with the client."></textarea>
			</label>

			{#if errorMessage}<div class="alert alert-error" role="alert">{errorMessage}</div>{/if}
			<div class="assign-actions">
				<button type="submit" class="btn btn-primary btn-sm" data-mutates disabled={saving || !choice}>
					{saving ? 'Assigning…' : 'Assign case'}
				</button>
			</div>
		</form>
	{/if}
</div>

<style>
	.assign {
		margin-top: 12px;
		padding-top: 12px;
		border-top: 1px solid var(--grey-line);
	}
	.assign-row {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.assign-label {
		font-size: 12px;
		color: var(--grey-text);
	}
	.assign-name {
		font-size: 13px;
		color: var(--navy-dark);
		flex: 1;
	}
	.assign-tag {
		margin-left: 6px;
		font-size: 10px;
		font-weight: 600;
		padding: 1px 6px;
		border-radius: 8px;
		background: var(--orange-lt, #fff1e6);
		color: var(--orange-dk);
	}
	.assign-tag.muted {
		background: var(--grey-bg);
		color: var(--grey-text);
	}
	.assign-form {
		display: grid;
		gap: 10px;
		margin-top: 10px;
	}
	.assign-field {
		display: grid;
		gap: 4px;
		font-size: 12px;
		color: var(--grey-text);
	}
	.assign-field em {
		font-style: normal;
		opacity: 0.8;
	}
	.assign-new {
		display: grid;
		gap: 6px;
	}
	.assign-hint {
		margin: 0;
		font-size: 11px;
		color: var(--grey-text);
	}
	.assign-msg {
		margin-top: 8px;
	}
</style>
