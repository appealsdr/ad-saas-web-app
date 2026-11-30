/** Tiny HTTP client with a cookie jar. Redirects are returned, not followed. */
export function createClient(base) {
	const jar = new Map();
	return {
		jar,
		async req(path, { method = 'GET', form, json, headers = {}, origin = base } = {}) {
			const h = { accept: 'text/html', ...headers };
			if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
			let body;
			if (form) { body = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
			if (json) { body = JSON.stringify(json); h['content-type'] = 'application/json'; h.accept = 'application/json'; }
			if (method !== 'GET' && origin) h.origin = origin;
			const res = await fetch(base + path, { method, headers: h, body, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
			for (const c of res.headers.getSetCookie()) {
				const [kv] = c.split(';');
				const i = kv.indexOf('=');
				const name = kv.slice(0, i);
				const value = kv.slice(i + 1);
				if (value === '' || /max-age=0|expires=thu, 01 jan 1970/i.test(c)) jar.delete(name);
				else jar.set(name, value);
			}
			return { status: res.status, headers: res.headers, location: res.headers.get('location'), text: await res.text() };
		},
		/** Submit a SvelteKit form action the way a browser without JavaScript would. */
		post(path, form, extra = {}) {
			return this.req(path, { method: 'POST', form, ...extra });
		}
	};
}
