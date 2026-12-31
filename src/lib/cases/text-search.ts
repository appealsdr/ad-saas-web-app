/** Browser side of /api/cases/search: asks shortly after typing stops and keeps the newest answer. */
import { writable } from 'svelte/store';

export function createCaseTextSearch(delayMs = 300) {
	const state = writable<{ ids: ReadonlySet<string>; pending: boolean }>({ ids: new Set(), pending: false });
	let timer: ReturnType<typeof setTimeout> | undefined;
	let asked = '';
	let answered = '';

	function run(query: string) {
		const q = query.trim();
		if (q === asked) return;
		asked = q;
		clearTimeout(timer);
		if (q.length < 2) {
			answered = '';
			state.set({ ids: new Set(), pending: false });
			return;
		}
		// Keep the previous matches only while the new text narrows them.
		const narrows = !!answered && q.toLowerCase().startsWith(answered.toLowerCase());
		state.update((s) => ({ ids: narrows ? s.ids : new Set(), pending: true }));
		timer = setTimeout(async () => {
			let ids: string[] = [];
			try {
				const res = await fetch(`/api/cases/search?q=${encodeURIComponent(q)}`);
				if (res.ok) ids = ((await res.json()) as { ids: string[] }).ids;
			} catch {
				/* offline: the field search still applies */
			}
			if (q !== asked) return;
			answered = q;
			state.set({ ids: new Set(ids), pending: false });
		}, delayMs);
	}

	return { subscribe: state.subscribe, run, stop: () => clearTimeout(timer) };
}
