/**
 * Access tokens for the monitor. Unlike spapi.getStoreAccessToken this never
 * writes to `stores`: that helper also sets spapi_status = 'connected' and
 * clears the error, which changes what the customer sees.
 */
import { sql } from '../db';
import { refreshAccessToken } from '../spapi';
import { timed } from './trace';

const SKEW_MS = 60_000;
const cache = new Map<string, { refreshToken: string; token: string; expiresAt: number }>();

export function lwaRefresh(refreshToken: string) {
	return timed('lwaRefreshToken', 'POST', '/auth/o2/token', () => refreshAccessToken(refreshToken));
}

export async function monitorAccessToken(storeId: string): Promise<string | null> {
	const [row] = await sql<{ spapi_refresh_token: string | null; spapi_access_token: string | null; spapi_access_token_expires_at: Date | null }[]>`
		SELECT spapi_refresh_token, spapi_access_token, spapi_access_token_expires_at FROM stores WHERE id = ${storeId} LIMIT 1
	`;
	if (!row?.spapi_refresh_token) return null;
	if (row.spapi_access_token && row.spapi_access_token_expires_at && row.spapi_access_token_expires_at.getTime() - SKEW_MS > Date.now()) {
		return row.spapi_access_token;
	}
	const hit = cache.get(storeId);
	if (hit && hit.refreshToken === row.spapi_refresh_token && hit.expiresAt - SKEW_MS > Date.now()) return hit.token;
	const t = await lwaRefresh(row.spapi_refresh_token);
	cache.set(storeId, { refreshToken: row.spapi_refresh_token, token: t.access_token, expiresAt: Date.now() + t.expires_in * 1000 });
	return t.access_token;
}
