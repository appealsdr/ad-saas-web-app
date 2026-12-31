/** Order ID / ASIN links. */
import { describe, expect, it } from 'vitest';
import { amazonDomain, amazonRefParts } from '../../src/lib/cases/amazon-links';

const links = (kind: 'order' | 'asin', value: string, mk?: string) =>
	amazonRefParts(kind, value, mk).flatMap((p) => (p.href ? [p.href] : []));

describe('amazon links', () => {
	it('picks the store marketplace, else amazon.com', () => {
		expect(amazonDomain('CA;US')).toBe('amazon.ca');
		expect(amazonDomain('Amazon.co.uk')).toBe('amazon.co.uk');
		expect(amazonDomain(null)).toBe('amazon.com');
	});

	it('links orders to Seller Central and ASINs to the product page', () => {
		expect(links('order', '113-1234567-7654321')).toEqual(['https://sellercentral.amazon.com/orders-v3/order/113-1234567-7654321']);
		expect(links('asin', 'B0ABCD1234, B0WXYZ9876', 'DE')).toEqual(['https://www.amazon.de/dp/B0ABCD1234', 'https://www.amazon.de/dp/B0WXYZ9876']);
	});

	it('leaves other text alone', () => {
		expect(amazonRefParts('asin', 'see attached')).toEqual([{ text: 'see attached', href: null }]);
		expect(links('order', 'N/A')).toEqual([]);
	});
});
