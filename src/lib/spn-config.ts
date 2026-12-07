/**
 * Settings of the SPN access page (/stores/<id>/spn). Edit, commit and deploy to change them.
 *
 * To set the walkthrough video:
 *   1. Put the file (.mp4 or .webm) in static/videos/spn/ (each page with videos has its own subfolder)
 *   2. Set `videoPath` to '/videos/spn/<file name>', for example '/videos/spn/spn-access.mp4'
 *
 * An empty `videoPath` shows a placeholder. Everything in static/ is public: anyone with the link can watch it.
 */
export const SPN_CONFIG: { videoPath: string; sellerCentralUrl: string } = {
	videoPath: '',
	/** Where the "Open Amazon Seller Central" link goes. */
	sellerCentralUrl: 'https://sellercentral.amazon.com/'
};
