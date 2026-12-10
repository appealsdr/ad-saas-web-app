/**
 * Admin console status chips. Staff see the raw Salesforce Case.Status, coloured
 * by the group the client app shows it as ($lib/cases/case-status).
 */
import { caseStatusBadge, type CaseStatusFields, type StatusVariant } from '$lib/cases/case-status';

const CHIP: Record<StatusVariant, [background: string, text: string]> = {
	grey: ['#F1F5F9', '#475569'],
	orange: ['#FFEDD5', '#c2410c'],
	red: ['#FEE2E2', '#b91c1c'],
	blue: ['#DBEAFE', '#1d4ed8'],
	green: ['#DCFCE7', '#15803d']
};

/** [background, text] colours for a case's status chip; title = the label clients see. */
export function caseChip(c: CaseStatusFields): { bg: string; fg: string; title: string } {
	const badge = caseStatusBadge(c);
	const [bg, fg] = CHIP[badge.variant];
	return { bg, fg, title: `Shown to clients as “${badge.label}”` };
}
