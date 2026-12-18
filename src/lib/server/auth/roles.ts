import type { UserRole } from '$lib/types';

export function canManageAccountContacts(role: string | null | undefined): boolean {
	return role === 'owner' || role === 'admin';
}

export function isAccountOwner(role: string | null | undefined): boolean {
	return role === 'owner';
}

/**
 * Assistants work only on the Cases assigned to them, in the stores they are attached to.
 * They never manage the store, billing, contacts or Amazon connections.
 */
export function isAssistant(role: string | null | undefined): boolean {
	return role === 'assistant';
}

export function parseUserRole(role: string | null | undefined): UserRole {
	if (role === 'owner' || role === 'admin' || role === 'member' || role === 'assistant') return role;
	return 'member';
}
