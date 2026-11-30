/**
 * Preloaded into the app server during local smoke tests (`node --import`). Refuses every outbound
 * connection that is not loopback, so the run can never touch a real Salesforce org, Stripe, S3 or database.
 * Each refusal is printed with a marker that the runner reports.
 */
import net from 'node:net';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);
const original = net.Socket.prototype.connect;

net.Socket.prototype.connect = function (...args) {
	// Node calls this as (options, cb), (port, host, cb), (path, cb), or with an already-normalised array.
	const first = Array.isArray(args[0]) ? args[0][0] : args[0];
	let host = null;
	if (typeof first === 'object' && first !== null) host = first.path ? null : (first.host ?? 'localhost');
	else if (typeof first === 'number') host = typeof args[1] === 'string' ? args[1] : 'localhost';
	if (host !== null && !LOOPBACK.has(host)) {
		console.error(`[network-guard] blocked outbound connection to ${host}`);
		process.nextTick(() => this.destroy(new Error(`Outbound connection to ${host} blocked by the smoke test`)));
		return this;
	}
	return original.apply(this, args);
};
