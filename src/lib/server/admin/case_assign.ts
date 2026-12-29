/**
 * Admin console: reassign a Case, with the same rules as the owner's "Reassign" (assistants/access).
 * Differences: the actor is staff, not a customer user, so no users id is recorded on the rows (the
 * audit event names the actor), and a note goes in the assignee's email instead of the case chat.
 */
import { sql } from '$lib/server/db';
import { addStoreAssistant, assignCase } from '$lib/server/assistants/access';
import { inviteAssistant } from '$lib/server/account/contacts';
import { sendCaseAssignedEmail } from '$lib/server/salesforce/email';
import { recordAudit, type AuditActor } from './audit';
import { ActionError, requireReason } from './actions';

export interface AdminAssignInput {
	accountId: string;
	storeId: string;
	caseId: string;
	caseNumber: string | null;
	subject: string | null;
	/** A contact the store offers, or '__new__' to create an assistant first. */
	contactId: string;
	newPerson?: { firstName: string; lastName: string; email: string; phone: string; password: string; confirm: string };
	note: string;
	reason: string | null;
}

export async function adminAssignCase(
	ctx: { actor: AuditActor; ip?: string | null; origin: string },
	input: AdminAssignInput
): Promise<{ message: string }> {
	const why = requireReason(input.reason);
	const note = input.note.trim().slice(0, 2000);
	const [store] = await sql<{ name: string; sfdc_account_id: string | null }[]>`
		SELECT s.name, a.sfdc_account_id FROM stores s JOIN accounts a ON a.id = s.account_id
		WHERE s.id = ${input.storeId} AND s.account_id = ${input.accountId}
	`;
	if (!store) throw new ActionError('Store not found on this account.', 404);

	let contactId = input.contactId;
	const created = contactId === '__new__';
	if (created) {
		const p = input.newPerson;
		if (!p) throw new ActionError('Enter the new person’s details.', 400);
		if (p.password && p.password !== p.confirm) throw new ActionError('Passwords do not match.', 400);
		const invited = await inviteAssistant({
			accountId: input.accountId,
			actorUserId: null,
			sfdcAccountId: store.sfdc_account_id,
			firstName: p.firstName,
			lastName: p.lastName,
			email: p.email,
			phone: p.phone,
			password: p.password || undefined,
			origin: ctx.origin
		});
		if (!invited.ok) throw new ActionError(invited.error, invited.status === 409 ? 409 : invited.status === 400 ? 400 : 502);
		const attached = await addStoreAssistant({ storeId: input.storeId, accountId: input.accountId, contactId: invited.contactId, actorUserId: null });
		if (!attached.ok) throw new ActionError(attached.error, 404);
		contactId = invited.contactId;
	}
	if (!contactId) throw new ActionError('Choose who to assign this case to.', 400);

	const result = await assignCase({ storeId: input.storeId, caseId: input.caseId, contactId, actorUserId: null, accountId: input.accountId });
	if (!result.ok) throw new ActionError(result.error, 400);
	const { assignee } = result;

	await recordAudit({
		actor: ctx.actor,
		action: 'case.assign',
		targetType: 'case',
		targetId: input.caseId,
		targetAccountId: input.accountId,
		outcome: 'success',
		reason: why,
		ip: ctx.ip,
		metadata: { storeId: input.storeId, contactId: assignee.contactId, assigneeEmail: assignee.email, createdAssistant: created }
	});

	if (assignee.userId) {
		await sendCaseAssignedEmail({
			to: assignee.email,
			assigneeName: assignee.name,
			assignedByName: 'The Appeals Doctor team',
			caseNumber: input.caseNumber,
			subject: input.subject,
			storeName: store.name,
			storeId: input.storeId,
			caseId: input.caseId,
			origin: ctx.origin,
			note: note || null,
			sfdcContactId: assignee.sfdcContactId,
			accountId: input.accountId
		});
	}
	return { message: `Case assigned to ${assignee.name}.` };
}
