/** Amazon links for the order ID and ASIN on a case. Pure functions only. */

/** Marketplace code (Store__c.Marketplaces__c, ';'-joined) → Amazon domain ending. */
const DOMAINS: Record<string, string> = {
	US: 'com', CA: 'ca', MX: 'com.mx', BR: 'com.br', UK: 'co.uk', GB: 'co.uk', DE: 'de', FR: 'fr', IT: 'it', ES: 'es',
	NL: 'nl', SE: 'se', PL: 'pl', TR: 'com.tr', AE: 'ae', SA: 'sa', EG: 'eg', IN: 'in', JP: 'co.jp', AU: 'com.au', SG: 'sg'
};

/** The store's first known marketplace; amazon.com when there is none. */
export function amazonDomain(marketplaces: string | null | undefined): string {
	for (const raw of (marketplaces ?? '').split(';')) {
		const code = raw.trim().toUpperCase().replace(/^AMAZON\./, '');
		const found = DOMAINS[code] ?? Object.values(DOMAINS).find((d) => d === code.toLowerCase());
		if (found) return `amazon.${found}`;
	}
	return 'amazon.com';
}

export type AmazonRefKind = 'order' | 'asin';

/** A field can hold several ids, or free text: only well-formed ids get a link. */
export function amazonRefParts(
	kind: AmazonRefKind,
	value: string,
	marketplaces?: string | null
): { text: string; href: string | null }[] {
	const domain = amazonDomain(marketplaces);
	const pattern = kind === 'order' ? /(\d{3}-\d{7}-\d{7})/ : /\b(B0[A-Za-z0-9]{8})\b/;
	// With one capture group, the ids are at the odd positions.
	return value
		.split(new RegExp(pattern, 'g'))
		.map((text, i) => ({
			text,
			href:
				i % 2 === 0
					? null
					: kind === 'order'
						? `https://sellercentral.${domain}/orders-v3/order/${text}`
						: `https://www.${domain}/dp/${text.toUpperCase()}`
		}))
		.filter((p) => p.text !== '');
}
