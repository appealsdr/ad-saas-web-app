<script context="module" lang="ts">
	// The Appeals Doctor icon set (24 pt grid, 1.5 pt stroke), shared with the mobile apps.
	// Copied from the sprite in ad-saas-ios-app, design/v1/icons.
	const PATHS = {
		search: '<circle cx="10.8" cy="10.8" r="6.3"/><path d="M15.5 15.5 20 20"/>',
		home: '<path d="M4.5 10.4 12 4.6l7.5 5.8V19a1 1 0 0 1-1 1H14.6v-5.2H9.4V20H5.5a1 1 0 0 1-1-1z"/>',
		'home-fill': '<path d="M4.5 10.4 12 4.6l7.5 5.8V19a1 1 0 0 1-1 1H14.6v-5.2H9.4V20H5.5a1 1 0 0 1-1-1z" fill="currentColor"/>',
		account: '<circle cx="12" cy="8.2" r="3.7"/><path d="M4.8 19.6c.9-3.4 3.7-5.3 7.2-5.3s6.3 1.9 7.2 5.3"/>',
		'account-fill': '<circle cx="12" cy="8.2" r="4.1" fill="currentColor" stroke="none"/><path d="M4.4 20c.8-3.8 3.8-6 7.6-6s6.8 2.2 7.6 6z" fill="currentColor" stroke="none"/>',
		stores: '<path d="M5.7 8.3h12.6l-.9 10.9a1.4 1.4 0 0 1-1.4 1.3H8a1.4 1.4 0 0 1-1.4-1.3z"/><path d="M9 10.6V7.4a3 3 0 0 1 6 0v3.2"/>',
		'stores-fill': '<path d="M5.7 8.3h12.6l-.9 10.9a1.4 1.4 0 0 1-1.4 1.3H8a1.4 1.4 0 0 1-1.4-1.3z M8.05 10.9a0.95 0.95 0 1 0 1.9 0a0.95 0.95 0 1 0 -1.9 0z M14.05 10.9a0.95 0.95 0 1 0 1.9 0a0.95 0.95 0 1 0 -1.9 0z" fill="currentColor" stroke="none" fill-rule="evenodd"/><path d="M9 8.3v-.9a3 3 0 0 1 6 0v.9"/>',
		cases: '<path d="M12 2.9 19.9 7.45v9.1L12 21.1l-7.9-4.55v-9.1z"/><path d="M7.10 12.20 9.50 12.20 10.85 9.50 13.05 14.90 14.40 12.20 16.90 12.20"/>',
		'cases-fill': '<path d="M12 2.9 19.9 7.45v9.1L12 21.1l-7.9-4.55v-9.1z M7.10 13.05L10.03 13.05L10.77 11.56L12.97 16.96L14.93 13.05L16.90 13.05L16.90 11.35L13.87 11.35L13.13 12.84L10.93 7.44L8.97 11.35L7.10 11.35z" fill="currentColor" stroke="none" fill-rule="evenodd"/>',
		inbox: '<path d="M3.5 13.6 6.15 5.9A1.35 1.35 0 0 1 7.43 5h9.14c.58 0 1.1.37 1.28.92l2.65 7.68V18.5A1.5 1.5 0 0 1 19 20H5a1.5 1.5 0 0 1-1.5-1.5z"/><path d="M3.6 13.6h4.6l1.45 2.4h4.7l1.45-2.4h4.6"/>',
		'inbox-fill': '<path d="M3.5 13.6 6.15 5.9A1.35 1.35 0 0 1 7.43 5h9.14c.58 0 1.1.37 1.28.92l2.65 7.68V18.5A1.5 1.5 0 0 1 19 20H5a1.5 1.5 0 0 1-1.5-1.5z M4.50 14.40L7.75 14.40L9.20 16.80L14.80 16.80L16.25 14.40L19.50 14.40L19.50 12.80L15.35 12.80L13.90 15.20L10.10 15.20L8.65 12.80L4.50 12.80z" fill="currentColor" stroke="none" fill-rule="evenodd"/>',
		receipt: '<path d="M6 4.5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v16l-2-1.3-2 1.3-2-1.3-2 1.3-2-1.3-2 1.3z"/><path d="M9 8.5h6M9 12h6M9 15.5h3.5"/>',
		help: '<path d="M12 2.9 19.9 7.45v9.1L12 21.1l-7.9-4.55v-9.1z"/><path d="M9.9 9.9a2.1 2.1 0 1 1 3 1.9c-.6.3-.9.8-.9 1.4v.3"/><circle cx="12" cy="16" r=".95" fill="currentColor" stroke="none"/>',
		bell: '<path d="M6.5 16.5V11a5.5 5.5 0 0 1 11 0v5.5L19 18H5z"/><path d="M10 20.6a2.1 2.1 0 0 0 4 0"/>',
		chat: '<path d="M20 11.6c0 3.9-3.6 6.9-8 6.9-1.1 0-2.2-.2-3.2-.55L4.9 19.2l1.15-3.3C4.75 14.7 4 13.2 4 11.6c0-3.9 3.6-6.9 8-6.9s8 3 8 6.9z"/>',
		doc: '<path d="M7 3.5h6.6L18.5 8.4V19.5a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z"/><path d="M13.5 3.6v4.9h4.9"/><path d="M9 13h6.5M9 16.5h4"/>',
		upload: '<path d="M12 15V4.6M8 8.5l4-3.9 4 3.9"/><path d="M5 13.5V18a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 18v-4.5"/>',
		alert: '<path d="M12 2.9 19.9 7.45v9.1L12 21.1l-7.9-4.55v-9.1z"/><path d="M12 8.2v4.7"/><circle cx="12" cy="15.9" r=".95" fill="currentColor" stroke="none"/>',
		building: '<path d="M5 20.5V5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v15.5M14 9.5h4a1 1 0 0 1 1 1v10M3.5 20.5h17"/><path d="M8 8h3M8 11.5h3M8 15h3"/>',
		lock: '<rect x="5.5" y="10.5" width="13" height="10" rx="2"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/><path d="M12 14.4v2.2"/>',
		mail: '<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="m4.2 7.2 7.8 5.9 7.8-5.9"/>',
		sliders: '<path d="M4 7h9.5M17.5 7H20M4 17h2.5M10.5 17H20"/><circle cx="15.5" cy="7" r="2"/><circle cx="8.5" cy="17" r="2"/>',
		globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.3 2.4 3.5 5.2 3.5 8.5s-1.2 6.1-3.5 8.5c-2.3-2.4-3.5-5.2-3.5-8.5S9.7 5.9 12 3.5z"/>',
		shield: '<path d="M12 3.5 19 6v5.6c0 4.3-2.9 7.4-7 8.9-4.1-1.5-7-4.6-7-8.9V6z"/><path d="M8.2 12.2h1.9l1.1-2.2 1.8 4.4 1.1-2.2h1.7"/>',
		logout: '<path d="M14 4.5H6.5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1H14"/><path d="M10 12h10M16.5 8.5 20 12l-3.5 3.5"/>',
		megaphone: '<path d="M4 10v4a1 1 0 0 0 1 1h2l6 4V5L7 9H5a1 1 0 0 0-1 1z"/><path d="M16.5 9.5a3.5 3.5 0 0 1 0 5"/>'
	};
	export type IconName = keyof typeof PATHS;
</script>

<script lang="ts">
	export let name: IconName;
	export let size = 20;
</script>

<!-- Takes its colour from the surrounding text. -->
<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"
	stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-icon={name} style="display:block;flex-shrink:0">
	{@html PATHS[name]}
</svg>
