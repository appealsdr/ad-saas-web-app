/**
 * A very small stand-in for the Salesforce REST API, for LOCAL smoke tests only.
 *
 * It checks the JWT signature the app sends, remembers records the app creates, captures outgoing email
 * (so the test can follow verification and reset links), and can simulate an outage. It does not
 * understand SOQL: apart from Contact-by-email, every query returns no rows. It proves the app calls
 * Salesforce and survives its absence; it does NOT prove the real org accepts the data.
 */
import { createServer } from 'node:http';
import { createVerify } from 'node:crypto';

export async function startFakeSalesforce({ publicKey, clientId, username }) {
	const state = { records: [], emails: [], tokens: 0, outage: false, outageHits: 0 };
	const accessToken = 'fake-access-token';
	let base = '';
	let seq = 0;

	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const raw = Buffer.concat(chunks).toString('utf8');
		const url = new URL(req.url, base);
		const send = (status, body) => {
			res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
			res.end(body === undefined ? undefined : JSON.stringify(body));
		};

		if (state.outage) {
			state.outageHits++;
			return send(503, [{ errorCode: 'SERVER_UNAVAILABLE', message: 'Simulated outage' }]);
		}

		if (url.pathname === '/services/oauth2/token') {
			const [h, p, sig] = (new URLSearchParams(raw).get('assertion') ?? '').split('.');
			let claims = {};
			try { claims = JSON.parse(Buffer.from(p, 'base64url').toString()); } catch { /* rejected below */ }
			const signed = !!sig && createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url'));
			if (!signed || claims.iss !== clientId || claims.sub !== username || claims.aud !== base) {
				return send(400, { error: 'invalid_grant', error_description: 'bad assertion' });
			}
			state.tokens++;
			return send(200, { access_token: accessToken, instance_url: base, token_type: 'Bearer' });
		}

		if (req.headers.authorization !== `Bearer ${accessToken}`) return send(401, [{ errorCode: 'INVALID_SESSION_ID' }]);

		const path = url.pathname.replace(/^\/services\/data\/v[\d.]+/, '');
		if (path === '/' || path === '') return send(200, { sobjects: 'sobjects', query: 'query', search: 'search' });

		if (path === '/query') {
			const soql = url.searchParams.get('q') ?? '';
			const email = /FROM\s+Contact\s+WHERE\s+Email\s*=\s*'([^']*)'/i.exec(soql)?.[1];
			const records = email
				? state.records.filter((r) => r.object === 'Contact' && r.fields.Email === email).map((r) => ({ Id: r.id, AccountId: r.fields.AccountId ?? null }))
				: [];
			return send(200, { totalSize: records.length, done: true, records });
		}

		if (path === '/actions/standard/emailSimple') {
			for (const i of JSON.parse(raw).inputs ?? []) state.emails.push({ to: i.emailAddresses, subject: i.emailSubject, body: i.emailBody });
			return send(200, [{ actionName: 'emailSimple', errors: null, isSuccess: true, outputValues: null }]);
		}

		const [, kind, object, id] = path.split('/');
		if (kind === 'sobjects' && object) {
			if (req.method === 'POST' && !id) {
				const record = { object, id: `a0${String(++seq).padStart(16, '0')}`, fields: JSON.parse(raw) };
				state.records.push(record);
				return send(201, { id: record.id, success: true, errors: [] });
			}
			if (id === 'describe') return send(200, { name: object, fields: [], recordTypeInfos: [] });
			const record = state.records.find((r) => r.object === object && r.id === id);
			if (record && req.method === 'PATCH') {
				Object.assign(record.fields, JSON.parse(raw));
				return send(204);
			}
			if (record && req.method === 'GET') return send(200, { Id: record.id, ...record.fields });
		}
		return send(404, [{ errorCode: 'NOT_FOUND', message: `Not simulated: ${req.method} ${url.pathname}` }]);
	});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	base = `http://127.0.0.1:${server.address().port}`;
	return {
		url: base,
		state,
		find: (object, match = () => true) => state.records.filter((r) => r.object === object && match(r.fields)),
		stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); })
	};
}
