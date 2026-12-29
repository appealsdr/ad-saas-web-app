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
	/** What happens to the note (the admin console cannot post in the case chat). */
	export let noteHint = 'optional — posted in the case chat and tags them';
	/** The admin console records a reason for every change. */
	export let askReason = false;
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
		<button type="button" class="btn btn-outline btn-sm" on:click={() => (open = true)}>Reassign</button>
	</div>

	{#if successMessage && !open}<div class="alert alert-success assign-msg" role="status">{successMessage}</div>{/if}

	{#if open}
		<div class="modal-overlay" on:click={() => (open = false)} role="presentation">
		<div class="modal-box" on:click|stopPropagation role="dialog" aria-modal="true" aria-labelledby="assign-title">
			<div class="modal-hdr">
				<h3 id="assign-title">Reassign case</h3>
				<button type="button" class="modal-x" on:click={() => (open = false)} aria-label="Close">✕</button>
			</div>
			<div class="modal-body">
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
					<input class="form-control" name="phone" placeholder="Phone (optional)" autocomplete="off" />
					<input class="form-control" name="password" type="password" minlength="8" placeholder="Password (optional)" autocomplete="new-password" />
					<input class="form-control" name="confirm" type="password" minlength="8" placeholder="Confirm password" autocomplete="new-password" />
					<p class="assign-hint">
						Set a password to share with them yourself, or leave it empty and they get an email to choose their own. They will see only this store and the cases assigned to them.
					</p>
				</div>
			{/if}

			<label class="assign-field">
				<span>Note for them <em>({noteHint})</em></span>
				<textarea class="form-control" name="note" rows="2" maxlength="2000" placeholder="e.g. Please check the invoice dates with the client."></textarea>
			</label>

			{#if askReason}
				<label class="assign-field">
					<span>Reason <em>(required, 5–500 characters — kept in the audit log)</em></span>
					<input class="form-control" name="reason" required minlength="5" maxlength="500" />
				</label>
			{/if}

			{#if errorMessage}<div class="alert alert-error" role="alert">{errorMessage}</div>{/if}
			<div class="assign-actions">
				<button type="button" class="btn btn-outline btn-sm" on:click={() => (open = false)}>Cancel</button>
				<button type="submit" class="btn btn-primary btn-sm" data-mutates disabled={saving || !choice}>
					{saving ? 'Assigning…' : 'Assign case'}
				</button>
			</div>
		</form>
			</div>
		</div>
		</div>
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
	.assign-actions {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
	}
	.modal-overlay {
		position: fixed;
		inset: 0;
		z-index: 1000;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 24px;
		background: rgba(17, 29, 51, 0.6);
		backdrop-filter: blur(4px);
	}
	.modal-box {
		width: 100%;
		max-width: 520px;
		max-height: 90vh;
		overflow-y: auto;
		background: white;
		border-radius: 18px;
		box-shadow: 0 24px 80px rgba(0, 0, 0, 0.3);
	}
	.modal-hdr {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 18px 24px 14px;
		border-bottom: 1px solid var(--grey-line);
	}
	.modal-hdr h3 {
		margin: 0;
		font-size: 16px;
		font-weight: 700;
	}
	.modal-x {
		width: 28px;
		height: 28px;
		border: none;
		border-radius: 50%;
		background: #f3f4f6;
		cursor: pointer;
	}
	.modal-body {
		padding: 20px 24px;
	}
</style>
