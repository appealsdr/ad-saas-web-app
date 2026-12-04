import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { workspace } from '$lib/server/admin/workspace';
import { roleHas } from '$lib/server/admin/permissions';
import { auditActor, clientIp, isUuid } from '$lib/server/admin/guard';
import { recordAudit } from '$lib/server/admin/audit';
import { listMonitorErrors, listMonitorStores, listScheduledRuns, monitorSwitches, storeMonitorDetail, trackingCatalog } from '$lib/server/amazon_monitor/admin-view';
import { runManualCheck } from '$lib/server/amazon_monitor/manual';
import { describeError, logError } from '$lib/server/error_log';

/** Postgres "undefined table / column": migration 049 has not been applied here. */
const isMissingSchema = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string } | null)?.code));

export const load: PageServerLoad = async (event) => {
	const { staff, accountId } = await workspace(event, 'accounts.read');
	const base = { switches: monitorSwitches(), catalog: trackingCatalog(), canRun: roleHas(staff.role, 'accounts.update') };
	try {
		const stores = await listMonitorStores(accountId);
		const wanted = event.url.searchParams.get('store');
		// Only a store of THIS account can be selected.
		const selected = stores.find((s) => s.id === wanted) ?? stores[0] ?? null;
		const [detail, scheduled, errors] = await Promise.all([
			selected ? storeMonitorDetail(selected.id) : null,
			listScheduledRuns(),
			listMonitorErrors(accountId)
		]);
		return { ...base, ready: true as const, stores: [...stores], selectedId: selected?.id ?? null, detail, scheduled: [...scheduled], errors };
	} catch (e) {
		if (!isMissingSchema(e)) throw e;
		return { ...base, ready: false as const, stores: [], selectedId: null, detail: null, scheduled: [], errors: [] };
	}
};

export const actions: Actions = {
	/** Observe-only check of one store. Changes nothing the customer can see. */
	check: async (event) => {
		const { staff, accountId } = await workspace(event, 'accounts.update');
		const storeId = String((await event.request.formData()).get('storeId') ?? '');
		if (!isUuid(storeId)) return fail(400, { error: 'Invalid store.' });
		let result: Awaited<ReturnType<typeof runManualCheck>>;
		try {
			result = await runManualCheck({ accountId, storeId, requestedBy: auditActor(staff).ref });
		} catch (e) {
			if (isMissingSchema(e)) return fail(409, { error: 'Apply database migration 049_amazon_monitor.sql first.' });
			const d = describeError(e);
			await logError({ source: 'amazon_monitor.manual', operation: 'manual_check', accountId, errorMessage: d.errorMessage, stack: d.stack, context: { storeId } });
			result = { ok: false, error: 'The check could not be completed. See the logs for details.' };
		}
		await recordAudit(
			{
				actor: auditActor(staff), ip: clientIp(event), action: 'spapi.monitor.check', targetType: 'store', targetId: storeId, targetAccountId: accountId,
				outcome: result.ok && result.status === 'succeeded' ? 'success' : 'failure'
			},
			undefined,
			{ bestEffort: true }
		);
		if (!result.ok) return fail(409, { error: result.error });
		return { runId: result.runId, status: result.status };
	}
};
