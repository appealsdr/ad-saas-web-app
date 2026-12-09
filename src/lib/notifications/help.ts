/** Setup instructions for desktop notifications, per browser and operating system. */

export type HelpPlatform = 'chrome-mac' | 'chrome-windows' | 'safari-mac';

export interface HelpSection {
	title: string;
	steps: string[];
}

export interface HelpGuide {
	id: HelpPlatform;
	label: string;
	sections: HelpSection[];
}

const CHROME_BROWSER: HelpSection = {
	title: 'In Chrome',
	steps: [
		'When Chrome asks to show notifications, click Allow.',
		'No question, or you blocked it before? Click the icon at the left of the address bar, turn Notifications on, then reload the page.'
	]
};

export const HELP_GUIDES: HelpGuide[] = [
	{
		id: 'chrome-mac',
		label: 'Chrome on Mac',
		sections: [
			CHROME_BROWSER,
			{
				title: 'On your Mac',
				steps: [
					'Open the Apple menu → System Settings → Notifications → Google Chrome.',
					'Turn on Allow notifications and choose banners or alerts (Temporary or Persistent on newer macOS).',
					'If there is also a "Google Chrome Helper (Alerts)" entry, allow it too.',
					'Turn off Focus / Do Not Disturb in Control Center.'
				]
			}
		]
	},
	{
		id: 'chrome-windows',
		label: 'Chrome on Windows',
		sections: [
			CHROME_BROWSER,
			{
				title: 'On Windows',
				steps: [
					'Open Start → Settings → System → Notifications.',
					'Turn Notifications on, and turn on Google Chrome in the list of apps.',
					'Turn off Do not disturb (Focus assist on Windows 10).'
				]
			}
		]
	},
	{
		id: 'safari-mac',
		label: 'Safari on Mac',
		sections: [
			{
				title: 'In Safari',
				steps: [
					'When Safari asks to send notifications, click Allow.',
					'No question, or you blocked it before? Open the Safari menu → Settings → Websites → Notifications, set this site to Allow, then reload the page.'
				]
			},
			{
				title: 'On your Mac',
				steps: [
					'Open the Apple menu → System Settings → Notifications.',
					'Select this website (or Safari) in the list and turn on Allow notifications.',
					'Turn off Focus / Do Not Disturb in Control Center.'
				]
			}
		]
	}
];

/** The guide to open first. Other Chromium browsers follow the Chrome steps closely. */
export function detectPlatform(userAgent: string): HelpPlatform {
	if (/Windows/i.test(userAgent)) return 'chrome-windows';
	if (/Safari\//.test(userAgent) && !/Chrome|Chromium|CriOS|Edg|OPR|Firefox/.test(userAgent)) return 'safari-mac';
	return 'chrome-mac';
}
