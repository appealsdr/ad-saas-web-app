/**
 * Quick references for an admin looking at an issue: a link to the stable
 * "main place", short steps to find the issue there, and notes.
 *
 * Seller Central deep links change often, so we only link to the top-level
 * page and describe the path in steps. The one deep link we do build is the
 * public product page (/dp/{asin}), which is stable.
 *
 * `verified` is false until someone has walked the steps in Seller Central and
 * confirmed the menu names. The steps below are drafts written from how
 * Seller Central is usually organised; treat them as a starting point.
 * Pure module: no database, no network.
 */
import { ISSUE_TYPES, ISSUE_TYPE_BY_KEY, type IssueTypeKey } from './catalog';

export const SELLER_CENTRAL_URL = 'https://sellercentral.amazon.com/';
/** Public storefront for the focus marketplace (US). */
export const STOREFRONT_URL = 'https://www.amazon.com';

export interface ReferenceLink {
	label: string;
	url: string;
}

export interface IssueReference {
	mainLink: ReferenceLink;
	directLinks: ReferenceLink[];
	steps: string[];
	notes: string[];
	/** True once a person has confirmed the steps in Seller Central. */
	verified: boolean;
}

/** What the step templates may use; all come from the issue's own evidence. */
export interface ReferenceContext {
	sku?: string | null;
	asin?: string | null;
	orderId?: string | null;
	category?: string | null;
	metric?: string | null;
	asins: string[];
}

interface Template {
	steps: (c: ReferenceContext) => string[];
	notes: string[];
	mainLabel?: string;
}

const find = (what: string, value: string | null | undefined, fallback: string) => (value ? `${what} ${value}` : fallback);

const ACCOUNT_HEALTH: Template = {
	mainLabel: 'Seller Central (Account Health is under Performance)',
	steps: () => [
		'Open Seller Central and sign in to the store.',
		'Open the Performance menu, then Account Health.',
		'Check the Account Health Rating and the status of each section.',
		'Open the section named in the issue and read any notice at the top.'
	],
	notes: [
		'What it means: Amazon reports the account as at risk or deactivated, or the rating is in the at-risk band.',
		'What to check: the notice text in Account Health, the date it appeared and any appeal deadline. Our data has the status and rating, not the reason.',
		'Common causes: policy violations, high defect rates, authenticity or documentation requests.'
	]
};

const PERFORMANCE: Template = {
	mainLabel: 'Seller Central (Account Health is under Performance)',
	steps: (c) => [
		'Open Seller Central, then Performance, then Account Health.',
		`Find the metric ${c.metric ?? 'named in the issue'} under Customer Service Performance or Shipping Performance.`,
		'Open the details to see the 7-day and 30-day windows and the affected orders.',
		'Compare the rate with the target shown beside it.'
	],
	notes: [
		'What it means: a rate in the Account Health report is past, or close to, Amazon\'s target.',
		'What to check: which window fired (7 or 30 days), the orders behind it and whether more orders are likely to count soon.',
		'Common causes: late shipments, missing or invalid tracking, seller-side cancellations, negative feedback, A-to-z claims.'
	]
};

const VIOLATION: Template = {
	mainLabel: 'Seller Central (Account Health is under Performance)',
	steps: (c) => [
		'Open Seller Central, then Performance, then Account Health.',
		'Scroll to Policy Compliance.',
		c.category ? `Open the category ${c.category} and review the listed violations.` : 'Open the category named in the issue and review the listed violations.',
		'Note the affected ASINs and any required action.'
	],
	notes: [
		'What it means: the violation count for a policy category went up between two Account Health reports.',
		'What to check: the affected ASINs, the required action and any deadline. The impact tier shown in our panel is our own estimate, not an Amazon value.',
		'Common causes: product authenticity, intellectual property complaints, listing policy and product safety reports.'
	]
};

const LISTING: Template = {
	mainLabel: 'Seller Central (Inventory is a top-level menu)',
	steps: (c) => [
		'Open Seller Central, then Inventory, then Manage All Inventory.',
		`Search for ${c.sku ? `SKU ${c.sku}` : c.asin ? `ASIN ${c.asin}` : 'the SKU or ASIN named in the issue'}.`,
		'Open the status or fix column on that row to read the issue message.',
		'Compare the message with the issue code in our panel.'
	],
	notes: [
		'What it means: Amazon applied an enforcement action to the listing, such as suppressed, removed or search-suppressed.',
		'What to check: the issue code and message, whether the listing is still buyable and whether the fix is a missing attribute, an image problem or a policy block.',
		'Common causes: missing required attributes, image requirements, restricted or gated products, policy actions.'
	]
};

const BRAND: Template = {
	mainLabel: 'Seller Central (Brands menu and Inventory)',
	steps: (c) => [
		'Open Seller Central and look for the brand or category approval area (usually under Inventory or Brands).',
		`Search for ${find('ASIN', c.asin, 'the ASIN named in the issue')} and open its listing issue.`,
		'Check whether approval is required and which documents Amazon asks for.'
	],
	notes: [
		'What it means: listing errors mention brand approval or restriction. This is inferred from message text and is not confirmed.',
		'What to check: whether the seller already holds approval, the brand registry status and the documents requested.',
		'Common causes: gated brands or categories, authorization letters, invoices from the manufacturer.'
	]
};

const FINANCE: Template = {
	mainLabel: 'Seller Central (Orders and Payments are top-level menus)',
	steps: (c) => [
		'Open Seller Central, then Orders, then Manage Orders.',
		`Search for ${find('order', c.orderId, 'the order id named in the issue')}.`,
		'Open the order to see its status and any claim or chargeback notice.',
		'For the money side, open Payments and review the transactions for that order.'
	],
	notes: [
		'What it means: Finances posted an A-to-z claim or chargeback against an order.',
		'What to check: amount, posted date, the claim reason and the response deadline. Our data has the posting, not the deadline.',
		'Common causes: item not received, item not as described, customer disputes with the card issuer.'
	]
};

const FEEDBACK: Template = {
	mainLabel: 'Seller Central (Feedback is under Performance)',
	steps: (c) => [
		'Open Seller Central, then Performance, then Feedback.',
		`Find ${c.orderId ? `the feedback for order ${c.orderId}` : 'the feedback named in the issue'}.`,
		'Check whether the feedback is eligible for removal and the reason Amazon lists.'
	],
	notes: [
		'What it means: negative feedback may qualify for removal.',
		'What to check: whether the feedback is about the product or about fulfilment, and the request status.',
		'Common causes: feedback about an FBA fulfilment issue or about the product rather than the seller.'
	]
};

const FBA: Template = {
	mainLabel: 'Seller Central (Inventory, then FBA)',
	steps: () => [
		'Open Seller Central, then Inventory, then FBA Inventory.',
		'Review storage usage against the limit.',
		'Check the capacity limits area for any increase request.'
	],
	notes: [
		'What it means: FBA storage or capacity needs attention.',
		'What to check: current limit, usage, the inventory performance index and any overage fees.',
		'Common causes: slow sales, excess stock, limit changes at the seasonal boundaries.'
	]
};

const GROWTH: Template = {
	mainLabel: 'Seller Central (Catalog, then Add Products)',
	steps: (c) => [
		'Open Seller Central and use the Catalog menu for listing and content tools.',
		`Search for ${find('ASIN', c.asin, 'the product named in the issue')}.`,
		'Review content status and any suggested improvements.'
	],
	notes: [
		'What it means: a growth or content request, not an Amazon enforcement issue.',
		'What to check: what the seller asked for and which content is missing.',
		'Common causes: new products, content refresh, brand launches.'
	]
};

const MANUAL: Template = {
	steps: () => [
		'Open Seller Central and sign in to the store.',
		'Open the page related to the request with the menu search at the top.',
		'Record what you find in the Case.'
	],
	notes: [
		'What it means: Amazon\'s API gives no data for this type, so it is handled by a person.',
		'What to check: ask the seller what they see in Seller Central.'
	]
};

const BY_TYPE: Partial<Record<IssueTypeKey, Template>> = {
	ARBITRATION: FINANCE,
	AD_SUSPENSION: {
		mainLabel: 'Seller Central (Advertising menu)',
		steps: () => [
			'Open Seller Central, then Advertising, then Campaign Manager.',
			'Look for a notice about the ad account status at the top of the page.',
			'Open the policy notice for the reason and the steps to appeal.'
		],
		notes: [
			'What it means: advertising was suspended. Ads use a separate API connection, so we have no data here.',
			'What to check: the notice text, the date and the policy cited.',
			'Common causes: ad policy violations, product or content that is not allowed to be advertised.'
		]
	},
	EXPEDITED_APPEAL_48H: ACCOUNT_HEALTH,
	VENDOR_CENTRAL_REVIEW: MANUAL,
	ACCOUNT_OWNERSHIP_TRANSFER: MANUAL,
	SELLER_ACCOUNT_CREATION: MANUAL,
	TRADEMARK_APPLICATION: MANUAL,
	BRAND_PROTECTION: BRAND
};

const BY_GROUP: Record<string, Template> = {
	account: ACCOUNT_HEALTH,
	performance: PERFORMANCE,
	violation: VIOLATION,
	listing: LISTING,
	brand: BRAND,
	finance: FINANCE,
	feedback: FEEDBACK,
	fba: FBA,
	growth: GROWTH
};

function templateFor(type: IssueTypeKey): Template {
	return BY_TYPE[type] ?? BY_GROUP[ISSUE_TYPE_BY_KEY.get(type)?.group ?? ''] ?? MANUAL;
}

const ASIN = /^[A-Z0-9]{10}$/;

/** Pulls what the steps need out of an issue's stored evidence. Tolerates any shape. */
export function contextFromEvidence(evidence: unknown): ReferenceContext {
	const ev = (evidence && typeof evidence === 'object' ? evidence : {}) as Record<string, unknown>;
	const items = (Array.isArray(ev.items) ? ev.items : []).filter((i): i is Record<string, unknown> => !!i && typeof i === 'object');
	const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
	const asins = [...new Set(items.map((i) => str(i.asin)).filter((a): a is string => !!a && ASIN.test(a)))];
	return {
		sku: str(items[0]?.sku),
		asin: asins[0] ?? null,
		orderId: str(items[0]?.orderId),
		category: str(ev.label) ?? str(ev.category),
		metric: str(ev.metricName),
		asins
	};
}

export function referenceFor(type: IssueTypeKey, evidence: unknown): IssueReference {
	const t = templateFor(type);
	const c = contextFromEvidence(evidence);
	if (!c.metric && ISSUE_TYPE_BY_KEY.get(type)?.group === 'performance') c.metric = ISSUE_TYPE_BY_KEY.get(type)?.label ?? null;
	return {
		mainLink: { label: t.mainLabel ?? 'Seller Central', url: SELLER_CENTRAL_URL },
		directLinks: c.asins.slice(0, 5).map((a) => ({ label: `Product page for ${a}`, url: `${STOREFRONT_URL}/dp/${a}` })),
		steps: t.steps(c),
		notes: t.notes,
		verified: false
	};
}

/** Every catalog type has a reference; used by the test that keeps this true when types are added. */
export function typesWithoutReference(): IssueTypeKey[] {
	return ISSUE_TYPES.map((t) => t.key).filter((k) => {
		const r = referenceFor(k, {});
		return !r.mainLink.url || r.steps.length === 0 || r.notes.length === 0;
	});
}
