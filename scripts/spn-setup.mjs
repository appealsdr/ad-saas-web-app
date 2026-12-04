// One-time SP-API Notifications destination setup (grantless — no seller involved).
// docs/spapi-investigation.md §2.3.
//
//   node scripts/spn-setup.mjs                 # list existing destinations (read-only)
//   node scripts/spn-setup.mjs --create-sqs    # register SPN_SQS_QUEUE_ARN as a destination
//   node scripts/spn-setup.mjs --create-eventbridge   # register EventBridge for SPN_AWS_ACCOUNT_ID / SPN_AWS_REGION
//
// Reads .env: SPAPI_LWA_CLIENT_ID, SPAPI_LWA_CLIENT_SECRET, SPN_SQS_QUEUE_ARN,
// SPN_AWS_ACCOUNT_ID, SPN_AWS_REGION. Prints the destinationId to put in
// SPN_SQS_DESTINATION_ID / SPN_EVENTBRIDGE_DESTINATION_ID. Re-running --create
// for an already-registered resource returns Amazon's conflict error — list first.
import { readFileSync } from 'node:fs';

const env = { ...process.env };
try {
	for (const line of readFileSync('.env', 'utf8').split('\n')) {
		const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
		if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '').trim();
	}
} catch {
	/* no .env — rely on process env */
}

const BASE = 'https://sellingpartnerapi-na.amazon.com';

async function grantlessToken() {
	const res = await fetch('https://api.amazon.com/auth/o2/token', {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'client_credentials',
			scope: 'sellingpartnerapi::notifications',
			client_id: env.SPAPI_LWA_CLIENT_ID ?? '',
			client_secret: env.SPAPI_LWA_CLIENT_SECRET ?? ''
		})
	});
	const body = await res.json();
	if (!res.ok) throw new Error(`LWA grantless token failed (${res.status}): ${JSON.stringify(body)}`);
	return body.access_token;
}

async function call(token, method, path, body) {
	const res = await fetch(`${BASE}${path}`, {
		method,
		headers: { 'x-amz-access-token': token, 'content-type': 'application/json' },
		body: body ? JSON.stringify(body) : undefined
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${text}`);
	return text ? JSON.parse(text) : {};
}

const arg = process.argv[2];
const token = await grantlessToken();

if (arg === '--create-sqs') {
	if (!env.SPN_SQS_QUEUE_ARN) throw new Error('Set SPN_SQS_QUEUE_ARN first.');
	const r = await call(token, 'POST', '/notifications/v1/destinations', {
		name: 'appeals-doctor-spn-sqs',
		resourceSpecification: { sqs: { arn: env.SPN_SQS_QUEUE_ARN } }
	});
	console.log(`SPN_SQS_DESTINATION_ID=${r.payload.destinationId}`);
} else if (arg === '--create-eventbridge') {
	if (!env.SPN_AWS_ACCOUNT_ID || !env.SPN_AWS_REGION) throw new Error('Set SPN_AWS_ACCOUNT_ID and SPN_AWS_REGION first.');
	const r = await call(token, 'POST', '/notifications/v1/destinations', {
		name: 'appeals-doctor-spn-eventbridge',
		resourceSpecification: { eventBridge: { accountId: env.SPN_AWS_ACCOUNT_ID, region: env.SPN_AWS_REGION } }
	});
	console.log(`SPN_EVENTBRIDGE_DESTINATION_ID=${r.payload.destinationId}`);
	console.log('Next: in EventBridge, associate the new partner event source with an event bus and add a rule');
	console.log('  { "source": [{ "prefix": "aws.partner/sellingpartnerapi.amazon.com" }] } → target: the SPN SQS queue.');
} else {
	const r = await call(token, 'GET', '/notifications/v1/destinations');
	for (const d of r.payload ?? []) console.log(`${d.destinationId}  ${d.name}  ${JSON.stringify(d.resource)}`);
	if (!(r.payload ?? []).length) console.log('No destinations registered yet.');
}
