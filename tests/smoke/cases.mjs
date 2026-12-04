/**
 * The local smoke cases, run in order. IDs are listed in docs/test-plan.md — keep the two in step.
 * `needs` names earlier cases whose result this one depends on; if one failed, this one is skipped.
 */
import assert from 'node:assert/strict';

const customer = {
	name: 'Jordan Rivera',
	company: 'Smoke Test Trading',
	email: 'jordan.rivera@smoke-customer.com',
	phone: '+1 212 555 0187',
	// Must pass the app's website check, which rejects example.com. Only a DNS lookup is made.
	website: 'iana.org',
	password: 'Smoke-Correct-Horse-9'
};
const NEW_PASSWORD = 'Smoke-Battery-Staple-7';
const STORE_NAME = 'Smoke Storefront';
const OTHER_STORE = 'Someone Else Store';
const shared = {};

/** The error message a page shows, so a failure says why. */
const pageError = (r) => /class="[^"]*alert-error[^"]*"[^>]*>(?:\s|<!--.*?-->)*([^<]+)/.exec(r.text ?? '')?.[1].trim();
const explain = (r) => (r.location ? ` → ${r.location}` : pageError(r) ? ` — page says "${pageError(r)}"` : '');
const status = (r, expected, what) => assert.equal(r.status, expected, `${what}: expected ${expected}, got ${r.status}${explain(r)}`);
const redirectsTo = (r, expected, what) => {
	assert.ok([302, 303, 307, 308].includes(r.status), `${what}: expected a redirect, got ${r.status}${explain(r)}`);
	const ok = expected instanceof RegExp ? expected.test(r.location) : r.location === expected;
	assert.ok(ok, `${what}: redirected to ${r.location}, expected ${expected}`);
};
const contains = (r, text, what) => assert.ok(r.text.includes(text), `${what}: page does not show "${text}"`);

/** The newest link of the given path in an email sent to `to`, as a path on this app. */
function emailLink(ctx, to, path) {
	const mail = ctx.salesforce.state.emails.findLast((m) => m.to === to && m.body.includes(path));
	assert.ok(mail, `no email with a ${path} link was sent to ${to}`);
	const url = new URL(mail.body.match(/https?:\/\/\S+/g).find((u) => u.includes(path)));
	assert.equal(url.origin, ctx.base, 'email link points at the wrong host');
	return url.pathname + url.search;
}

const signupForm = (overrides = {}) => ({
	...customer, confirm: customer.password, fax_number: '', _t: String(Date.now() - 10_000), ...overrides
});

async function login(ctx, password = customer.password) {
	const c = ctx.client();
	const r = await c.post('/login?/login', { email: customer.email, password });
	redirectsTo(r, '/dashboard', 'login');
	assert.ok(c.jar.has('session'), 'login did not set a session cookie');
	return c;
}

const page = (id, path, title, expect) => ({
	id, area: 'Main screens', title, needs: ['SMK-12'],
	async run(ctx) {
		const r = await shared.user.req(path);
		status(r, 200, path);
		if (expect) contains(r, expect, path);
	}
});

export const cases = [
	// ── Application is up ──
	{ id: 'SMK-01', area: 'Application is up', title: 'Sign-in page loads with its scripts and styles', async run(ctx) {
		const c = ctx.client();
		const r = await c.req('/login');
		status(r, 200, '/login');
		contains(r, 'name="password"', '/login');
		const assets = [...new Set(r.text.match(/_app\/immutable\/[^"' )]+\.(?:js|css)/g) ?? [])];
		assert.ok(assets.length > 0, 'no built assets referenced');
		for (const a of assets) status(await c.req(`/${a}`), 200, a);
	} },
	{ id: 'SMK-02', area: 'Application is up', title: 'Salesforce connection check succeeds (signed token accepted)', async run(ctx) {
		const r = await ctx.client().req('/api/sfdc/ping', { headers: { accept: 'application/json' } });
		status(r, 200, '/api/sfdc/ping');
		assert.equal(JSON.parse(r.text).ok, true);
		assert.ok(ctx.salesforce.state.tokens >= 1, 'no token was requested');
	} },

	// ── Access control ──
	{ id: 'SMK-03', area: 'Access control', title: 'Signed-out visitors are sent to sign-in', async run(ctx) {
		const c = ctx.client();
		for (const p of ['/dashboard', '/stores', '/payments', '/accounts', '/issues']) redirectsTo(await c.req(p), /^\/login\?next=/, p);
		redirectsTo(await c.req('/admin/accounts'), /^\/admin\/login/, '/admin/accounts');
	} },
	{ id: 'SMK-04', area: 'Access control', title: 'Public API and Stripe webhook reject unauthenticated calls', async run(ctx) {
		const c = ctx.client();
		status(await c.req('/api/v1/stores', { headers: { accept: 'application/json' } }), 401, 'API without key');
		status(await c.req('/api/v1/stores', { headers: { accept: 'application/json', authorization: 'Bearer adi_invalid' } }), 401, 'API with bad key');
		status(await c.req('/api/stripe/webhook', { method: 'POST', json: {} }), 400, 'unsigned webhook');
		status(await c.req('/api/stripe/webhook', { method: 'POST', json: {}, headers: { 'stripe-signature': 't=1,v1=bad' } }), 400, 'badly signed webhook');
	} },

	// ── Sign-up and onboarding ──
	{ id: 'SMK-05', area: 'Sign-up', title: 'Sign-up form rejects mismatched passwords', async run(ctx) {
		const r = await ctx.client().post('/register?/register', signupForm({ confirm: 'something-else-1' }));
		status(r, 400, 'register');
		contains(r, 'Passwords do not match', 'register');
	} },
	{ id: 'SMK-06', area: 'Sign-up', title: 'New customer signs up and receives a confirmation email', async run(ctx) {
		const r = await ctx.client().post('/register?/register', signupForm());
		redirectsTo(r, /^\/register\/check-email/, 'register');
		shared.verifyPath = emailLink(ctx, customer.email, '/register/verify');
		assert.equal(ctx.salesforce.find('Contact').length, 0, 'Salesforce records must not exist before the email is confirmed');
	} },
	{ id: 'SMK-07', area: 'Sign-up', title: 'Sign-in is refused until the email is confirmed', needs: ['SMK-06'], async run(ctx) {
		const c = ctx.client();
		const r = await c.post('/login?/login', { email: customer.email, password: customer.password });
		status(r, 403, 'login');
		assert.ok(!c.jar.has('session'), 'a session was issued');
		shared.verifyPath = emailLink(ctx, customer.email, '/register/verify');
	} },
	{ id: 'SMK-08', area: 'Sign-up', title: 'Confirmation link signs the customer in', needs: ['SMK-06'], async run(ctx) {
		shared.user = ctx.client();
		redirectsTo(await shared.user.req(shared.verifyPath), '/dashboard', 'verify');
		assert.ok(shared.user.jar.has('session'), 'no session cookie');
	} },
	{ id: 'SMK-09', area: 'Sign-up', title: 'Salesforce Account and Contact are created and linked', needs: ['SMK-08'], async run(ctx) {
		const [account] = ctx.salesforce.find('Account', (f) => f.Name === customer.company);
		assert.ok(account, 'no Account created');
		const [contact] = ctx.salesforce.find('Contact', (f) => f.Email === customer.email);
		assert.ok(contact, 'no Contact created');
		assert.equal(contact.fields.AccountId, account.id, 'Contact is not linked to the Account');
		const [row] = await ctx.sql`SELECT u.account_id, u.sfdc_contact_id, a.sfdc_account_id FROM users u JOIN accounts a ON a.id = u.account_id WHERE u.email = ${customer.email}`;
		assert.equal(row.sfdc_account_id, account.id, 'Account id not saved locally');
		assert.equal(row.sfdc_contact_id, contact.id, 'Contact id not saved locally');
		shared.accountId = row.account_id;
	} },
	{ id: 'SMK-10', area: 'Sign-up', title: 'Confirmation link cannot be used twice', needs: ['SMK-08'], async run(ctx) {
		redirectsTo(await ctx.client().req(shared.verifyPath), '/login?verified=1', 'reused link');
	} },
	{ id: 'SMK-11', area: 'Sign-in', title: 'Wrong password is refused', needs: ['SMK-08'], async run(ctx) {
		const c = ctx.client();
		const r = await c.post('/login?/login', { email: customer.email, password: 'wrong-password-123' });
		status(r, 401, 'login');
		contains(r, 'Invalid email or password.', 'login');
		assert.ok(!c.jar.has('session'));
	} },
	{ id: 'SMK-12', area: 'Sign-in', title: 'Customer signs in', needs: ['SMK-08'], async run(ctx) {
		shared.user = await login(ctx);
	} },

	// ── Stores ──
	{ id: 'SMK-13', area: 'Stores', title: 'Customer adds a store and it reaches Salesforce', needs: ['SMK-12', 'SMK-09'], async run(ctx) {
		const r = await shared.user.post('/stores?/create_store', { name: STORE_NAME, country: 'US' });
		redirectsTo(r, /^\/stores\/[0-9a-f-]{36}\?step=connect$/, 'create store');
		shared.storeId = r.location.split('/')[2].split('?')[0];
		const [row] = await ctx.sql`SELECT sfdc_store_id FROM stores WHERE id = ${shared.storeId}`;
		const [sf] = ctx.salesforce.find('Store__c', (f) => JSON.stringify(f).includes(shared.storeId));
		assert.ok(sf, 'no Store__c created');
		assert.equal(row.sfdc_store_id, sf.id, 'Store__c id not saved locally');
	} },

	// ── Main screens ──
	page('SMK-14', '/dashboard', 'Dashboard loads'),
	page('SMK-15', '/stores', 'Stores list loads'),
	{ id: 'SMK-16', area: 'Main screens', title: 'Store page loads', needs: ['SMK-13'], async run() {
		const r = await shared.user.req(`/stores/${shared.storeId}`);
		status(r, 200, 'store page');
		contains(r, STORE_NAME, 'store page');
	} },
	{ id: 'SMK-17', area: 'Main screens', title: 'Store services page loads', needs: ['SMK-13'], async run() {
		status(await shared.user.req(`/stores/${shared.storeId}/services`), 200, 'services page');
	} },
	page('SMK-18', '/issues', 'Cases list loads'),
	page('SMK-19', '/payments', 'Payments page loads'),
	page('SMK-20', '/accounts', 'Account page loads', customer.email),
	page('SMK-21', '/help', 'Help page loads'),
	page('SMK-22', '/feedback', 'Feedback page loads'),

	// ── Isolation and safety ──
	{ id: 'SMK-23', area: 'Access control', title: "Another account's store cannot be opened", needs: ['SMK-12'], async run(ctx) {
		const [a] = await ctx.sql`INSERT INTO accounts (name, email, onboarding_completed) VALUES ('Other Account', 'other@smoke-customer.com', true) RETURNING id`;
		const [s] = await ctx.sql`INSERT INTO stores (account_id, name) VALUES (${a.id}, ${OTHER_STORE}) RETURNING id`;
		const r = await shared.user.req(`/stores/${s.id}`);
		status(r, 404, "other account's store");
		assert.ok(!r.text.includes(OTHER_STORE), 'the other store name leaked');
		const list = await shared.user.req('/stores');
		assert.ok(!list.text.includes(OTHER_STORE), 'the other store appears in the list');
	} },
	{ id: 'SMK-24', area: 'Access control', title: 'Form posts from another website are rejected', needs: ['SMK-12'], async run(ctx) {
		const r = await shared.user.post('/stores?/create_store', { name: 'Forged Store' }, { origin: 'https://evil.example' });
		status(r, 403, 'cross-site post');
		const [{ n }] = await ctx.sql`SELECT count(*)::int AS n FROM stores WHERE name = 'Forged Store'`;
		assert.equal(n, 0, 'the forged store was created');
	} },

	// ── Resilience ──
	{ id: 'SMK-25', area: 'Salesforce outage', title: 'Dashboard, stores and sign-in still work while Salesforce is down', needs: ['SMK-13'], async run(ctx) {
		ctx.salesforce.state.outage = true;
		try {
			for (const p of ['/dashboard', '/stores', `/stores/${shared.storeId}`, '/issues', '/payments']) status(await shared.user.req(p), 200, p);
			await login(ctx);
			assert.ok(ctx.salesforce.state.outageHits > 0, 'the outage was never exercised');
		} finally {
			ctx.salesforce.state.outage = false;
		}
	} },

	// ── Staff ──
	{ id: 'SMK-26', area: 'Admin', title: 'Staff signs in with MFA and sees the new account', needs: ['SMK-09'], async run(ctx) {
		const email = 'staff@smoke-staff.com';
		const password = 'Smoke-Staff-Horse-9';
		await ctx.sql`INSERT INTO platform_staff (role, email, display_name, password_hash) VALUES ('platform_admin', ${email}, 'Smoke Staff', ${ctx.hashPassword(password)})`;
		const c = ctx.client();
		redirectsTo(await c.post('/admin/login', { email, password }), '/admin/mfa', 'staff password');
		const secret = /Key: ([A-Z2-7]+)/.exec((await c.req('/admin/mfa')).text)?.[1];
		assert.ok(secret, 'no MFA enrolment key shown');
		await c.post('/admin/mfa', { code: ctx.generateTotp(secret) });
		assert.ok(c.jar.has('admin_session'), 'no admin session after MFA');
		const list = await c.req('/admin/accounts');
		status(list, 200, 'admin accounts');
		contains(list, customer.company, 'admin accounts');
		status(await c.req(`/admin/accounts/${shared.accountId}`), 200, 'account workspace');
	} },

	// ── Sign-out and password reset ──
	{ id: 'SMK-27', area: 'Sign-in', title: 'Sign-out ends the session', needs: ['SMK-12'], async run(ctx) {
		const old = shared.user.jar.get('session');
		redirectsTo(await shared.user.post('/auth/logout', {}), '/login', 'logout');
		const replay = ctx.client();
		replay.jar.set('session', old);
		redirectsTo(await replay.req('/dashboard'), /^\/login/, 'old session after logout');
	} },
	{ id: 'SMK-28', area: 'Password reset', title: 'Customer resets the password by email and signs in with it', needs: ['SMK-08'], async run(ctx) {
		const c = ctx.client();
		status(await c.post('/forgot-password', { email: customer.email }), 200, 'forgot password');
		const path = emailLink(ctx, customer.email, '/reset-password');
		const token = new URL(path, ctx.base).searchParams.get('token');
		redirectsTo(await c.post('/reset-password', { token, password: NEW_PASSWORD, confirm: NEW_PASSWORD }), '/login?reset=1', 'reset password');
		status(await ctx.client().post('/login?/login', { email: customer.email, password: customer.password }), 401, 'old password');
		await login(ctx, NEW_PASSWORD);
	} },

	// ── Safety net for the run itself ──
	{ id: 'SMK-29', area: 'Run health', title: 'No server crashes, and nothing tried to reach an outside service', async run(ctx) {
		const lines = ctx.app.log.split('\n');
		const blocked = [...new Set(lines.filter((l) => l.includes('[network-guard]')))];
		assert.equal(blocked.length, 0, blocked.join('; '));
		const crashes = lines.filter((l) => /^(\[500\]|Error: |TypeError|ReferenceError)|Unhandled(Rejection| promise)/.test(l));
		assert.equal(crashes.length, 0, crashes.slice(0, 3).join('; '));
	} }
];
