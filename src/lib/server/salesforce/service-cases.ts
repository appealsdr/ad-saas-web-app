/**
 * Cases auto-created from a paid ServiceContract.
 *
 * When a ServiceContract + ContractLineItems are created in Salesforce, we
 * open one Case per line item so the technician team can start work. Also
 * exposes listing cases for a contract (Contract__c filter) for the contract
 * detail screen.
 */
import { sfdcQuery, sobjectCreate, SalesforceApiError } from './client';
import { logError } from '../error_log';
import { createOnboardingDocsRequiredFile } from './onboarding-docs';
import type { CaseSummary } from './cases';
import { isSalesforceId, soqlString } from './soql';

const CASE_OBJECT = 'Case';

// Resolve the "Custom" Case record type id once per process.
let cachedCustomRecordTypeId: string | null | undefined;

export async function getCaseCustomRecordTypeId(): Promise<string | null> {
	if (cachedCustomRecordTypeId !== undefined) return cachedCustomRecordTypeId;
	try {
		const r = await sfdcQuery<{ Id: string }>(
			`SELECT Id FROM RecordType WHERE SObjectType = 'Case' AND (DeveloperName = 'Custom' OR Name = 'Custom') LIMIT 1`
		);
		cachedCustomRecordTypeId = r.records[0]?.Id ?? null;
	} catch {
		cachedCustomRecordTypeId = null; // field/object not accessible → create without record type
	}
	return cachedCustomRecordTypeId;
}

export interface ServiceCaseInput {
	sfdcContractId: string;
	sfdcContractLineItemId: string;
	subject: string; // the service name
	sfdcAccountId: string;
	sfdcStoreId: string | null;
	sfdcContactId: string | null; // store point of contact
}

export type ServiceCaseResult =
	| { ok: true; id: string }
	| { ok: false; error: string; errorCode?: string };

/** Create one Case for a service line item. Best-effort (logs on failure). */
export async function createServiceCase(
	input: ServiceCaseInput,
	context: { userId?: string; accountId?: string } = {}
): Promise<ServiceCaseResult> {
	const recordTypeId = await getCaseCustomRecordTypeId();

	const payload: Record<string, unknown> = {
		Contract__c: input.sfdcContractId,
		Contract_Line_Item__c: input.sfdcContractLineItemId,
		Subject: input.subject,
		AccountId: input.sfdcAccountId,
		Status: 'New',
		Priority: 'High'
	};
	if (recordTypeId) payload.RecordTypeId = recordTypeId;
	if (input.sfdcStoreId) payload.Store__c = input.sfdcStoreId;
	if (input.sfdcContactId) payload.ContactId = input.sfdcContactId;

	try {
		const created = await sobjectCreate(CASE_OBJECT, payload);
		if (!created.success) {
			const error = `Case create returned success=false: ${JSON.stringify(created.errors)}`;
			await logError({
				source: 'salesforce.service_cases',
				operation: 'create_case',
				severity: 'warn',
				userId: context.userId,
				accountId: context.accountId,
				sfdcObject: CASE_OBJECT,
				errorMessage: error,
				context: { contractId: input.sfdcContractId, lineItemId: input.sfdcContractLineItemId }
			});
			return { ok: false, error };
		}
		// Every app-created case starts with an "Onboarding Documents" slot (best-effort).
		await createOnboardingDocsRequiredFile(created.id, context);
		return { ok: true, id: created.id };
	} catch (e) {
		const isSfErr = e instanceof SalesforceApiError;
		const errorMessage = e instanceof Error ? e.message : String(e);
		const errorCode = isSfErr ? e.errorCode : undefined;
		await logError({
			source: 'salesforce.service_cases',
			operation: 'create_case',
			severity: 'warn',
			userId: context.userId,
			accountId: context.accountId,
			sfdcObject: CASE_OBJECT,
			errorCode: errorCode ?? (isSfErr ? String(e.status) : undefined),
			errorMessage,
			stack: e instanceof Error ? e.stack : undefined,
			context: { contractId: input.sfdcContractId, lineItemId: input.sfdcContractLineItemId }
		});
		return { ok: false, error: errorMessage, errorCode };
	}
}

/** List the Cases attached to a ServiceContract (Contract__c filter). */
export async function listCasesForContract(
	sfdcContractId: string
): Promise<{ ok: true; cases: CaseSummary[] } | { ok: false; error: string }> {
	if (!isSalesforceId(sfdcContractId)) return { ok: true, cases: [] };
	const soql = `
		SELECT Id, CaseNumber, Subject, Status, IsClosed, Priority, CreatedDate, LastModifiedDate, RecordType.Name,
		       Order_ID__c, ASIN__c
		FROM ${CASE_OBJECT}
		WHERE Contract__c = ${soqlString(sfdcContractId)}
		ORDER BY CreatedDate DESC
		LIMIT 200
	`.trim();
	try {
		const result = await sfdcQuery<{
			Id: string;
			CaseNumber: string;
			Subject: string | null;
			Status: string;
			IsClosed?: boolean;
			Priority: string | null;
			CreatedDate: string;
			LastModifiedDate: string;
			RecordType: { Name: string } | null;
			Order_ID__c: string | null;
			ASIN__c: string | null;
		}>(soql);
		return {
			ok: true,
			cases: result.records.map((r) => ({
				Id: r.Id,
				CaseNumber: r.CaseNumber,
				Subject: r.Subject,
				Status: r.Status,
				isClosed: r.IsClosed === true,
				Priority: r.Priority,
				CreatedDate: r.CreatedDate,
				LastModifiedDate: r.LastModifiedDate,
				recordTypeName: r.RecordType?.Name ?? null,
				orderId: r.Order_ID__c ?? null,
				asin: r.ASIN__c ?? null
			}))
		};
	} catch (e) {
		const errorMessage = e instanceof Error ? e.message : String(e);
		await logError({
			source: 'salesforce.service_cases',
			operation: 'list_for_contract',
			sfdcObject: CASE_OBJECT,
			errorCode: e instanceof SalesforceApiError ? e.errorCode : undefined,
			errorMessage,
			context: { contractId: sfdcContractId }
		});
		return { ok: false, error: errorMessage };
	}
}

// ─── Cases opened through the public API (AD-1966) ──────────────────────

export interface ApiCaseInput {
	subject: string;
	description: string | null;
	priority: 'Low' | 'Medium' | 'High';
	sfdcAccountId: string;
	sfdcStoreId: string;
	sfdcContactId: string | null; // the integration's default user's Contact
}

/** Create a free-form Case for a store (not tied to a service contract). */
export async function createApiCase(
	input: ApiCaseInput,
	context: { userId?: string; accountId?: string } = {}
): Promise<ServiceCaseResult> {
	const recordTypeId = await getCaseCustomRecordTypeId();
	const payload: Record<string, unknown> = {
		Subject: input.subject,
		AccountId: input.sfdcAccountId,
		Store__c: input.sfdcStoreId,
		Status: 'New',
		Priority: input.priority,
		Origin: 'API'
	};
	if (input.description) payload.Description = input.description;
	if (recordTypeId) payload.RecordTypeId = recordTypeId;
	if (input.sfdcContactId) payload.ContactId = input.sfdcContactId;
	try {
		const created = await sobjectCreate(CASE_OBJECT, payload);
		if (!created.success) {
			const error = `Case create returned success=false: ${JSON.stringify(created.errors)}`;
			await logError({ source: 'salesforce.api_cases', operation: 'create_case', userId: context.userId, accountId: context.accountId, sfdcObject: CASE_OBJECT, errorMessage: error });
			return { ok: false, error };
		}
		await createOnboardingDocsRequiredFile(created.id, context);
		return { ok: true, id: created.id };
	} catch (e) {
		const isSfErr = e instanceof SalesforceApiError;
		const errorMessage = e instanceof Error ? e.message : String(e);
		await logError({
			source: 'salesforce.api_cases',
			operation: 'create_case',
			userId: context.userId,
			accountId: context.accountId,
			sfdcObject: CASE_OBJECT,
			errorCode: isSfErr ? (e.errorCode ?? String(e.status)) : undefined,
			errorMessage,
			stack: e instanceof Error ? e.stack : undefined
		});
		return { ok: false, error: errorMessage, errorCode: isSfErr ? e.errorCode : undefined };
	}
}
