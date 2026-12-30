<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import Topbar from '$components/layout/Topbar.svelte';

	// Client-facing "How to Use" guide. Static content — the (app) layout
	// guard already handles auth/onboarding, so no server load is needed.
	const sections = [
		{ id: 'getting-started', icon: 'home' as const,      title: 'Getting started' },
		{ id: 'dashboard',       icon: 'home' as const,      title: 'Your dashboard' },
		{ id: 'accounts',        icon: 'account' as const,   title: 'Account & team' },
		{ id: 'stores',          icon: 'stores' as const,     title: 'Stores & Amazon' },
		{ id: 'documents',       icon: 'upload' as const,    title: 'Uploading documents' },
		{ id: 'services',        icon: 'receipt' as const,   title: 'Buying services' },
		{ id: 'cases',           icon: 'cases' as const,      title: 'Tracking your cases' },
		{ id: 'payments',        icon: 'receipt' as const,   title: 'Invoices & payments' },
		{ id: 'faq',             icon: 'help' as const,  title: 'Tips & FAQ' }
	];
</script>

<svelte:head><title>How to Use — Appeals Doctor</title></svelte:head>

<Topbar title="How to Use Appeals Doctor" subtitle="A quick guide to getting the most out of your account" />

<div class="page">
	<div class="intro card">
		<h2>Welcome to Appeals Doctor 👋</h2>
		<p>
			This portal is where you manage your Amazon stores, submit the documents we need,
			track the progress of your appeals (we call them <strong>cases</strong>), and pay for
			services. This guide walks through each part of the app step by step. Use the menu
			below to jump to a topic, or read straight through.
		</p>
	</div>

	<!-- Table of contents -->
	<nav class="toc">
		{#each sections as s}
			<a class="toc-item" href={`#${s.id}`}>
				<Icon name={s.icon} size={18} />
				<span>{s.title}</span>
			</a>
		{/each}
	</nav>

	<!-- Getting started -->
	<section id="getting-started" class="card">
		<h2>1. Getting started</h2>
		<p>There are three ways to get into your account:</p>
		<ol>
			<li><strong>Email &amp; password</strong> — enter the email and password you registered with on the sign-in screen.</li>
			<li><strong>Continue with Google</strong> — use your Google account with one click. The first time you sign up with Google, we'll ask for a few details (your <strong>company name</strong>, website, and phone) to finish setting up your account.</li>
			<li><strong>Your personal sign-up link</strong> — if your Appeals Doctor team already set up your account and sent you a link by email, open it and choose a password. Your company, contact, stores and contract are already linked, so you'll see them as soon as you're in. Each link works once.</li>
		</ol>
		<div class="note">
			<strong>Creating an account yourself?</strong> After you register with email and password, we email you a <strong>verification link</strong>. Click it to confirm your address — your account is activated once you do. If the email doesn't arrive, check your spam folder.
		</div>
		<div class="note">
			<strong>Forgot your password?</strong> Click <em>Forgot password?</em> on the sign-in screen and we'll email you a secure reset link. The link is valid for one hour.
		</div>
		<p>Once you're signed in, use the menu on the left to move between sections. You can sign out any time from the button next to your name at the bottom of the menu.</p>
		<p><strong>First things to do:</strong></p>
		<ol>
			<li>Check your <strong>Dashboard</strong> for anything under <em>Outstanding Payments</em> or <em>Documents Pending</em>.</li>
			<li>Make sure your store is listed under <strong>Stores</strong> and connected to Amazon (see section 4).</li>
			<li>Add your colleagues under <strong>Accounts → Account Team</strong> (see <a href="#team">How to add a team member</a>).</li>
			<li>Pay any ready invoice from <strong>Payments</strong> (see <a href="#pay">How to pay</a>).</li>
		</ol>
	</section>

	<!-- Dashboard -->
	<section id="dashboard" class="card">
		<h2>2. Your dashboard</h2>
		<p>The <strong>Dashboard</strong> is your home screen. At a glance it shows:</p>
		<ul>
			<li><strong>Open Cases</strong> — appeals currently being worked on across all your stores.</li>
			<li><strong>Active Stores</strong> — how many stores you have and how many are connected to Amazon.</li>
			<li><strong>Pending Files</strong> — documents we still need from you. Click this to jump straight to what's outstanding.</li>
			<li><strong>Resolved This Month</strong> — cases closed out this month.</li>
		</ul>
		<p>
			When you have a payment waiting, an <strong>Outstanding Payments</strong> panel appears next to <strong>Action Required</strong>.
			It lists each contract with the total due — click <strong>View &amp; pay →</strong> to open it and pay (see <a href="#pay">How to pay</a>).
		</p>
		<p>
			Below the cards you'll find a <strong>Documents Pending</strong> banner (anything we're
			waiting on), your <strong>Recent Cases</strong>, and the <strong>Latest Comments</strong>
			from our team. Click any row to open it.
		</p>
	</section>

	<!-- Accounts -->
	<section id="accounts" class="card">
		<h2>3. Account &amp; team</h2>
		<p>The <strong>Accounts</strong> tab holds your company profile and the people on your account.</p>
		<ol>
			<li><strong>Company &amp; contact details</strong> — review your account information. Click <em>Edit</em> to update your primary contact (name, phone) or your billing address.</li>
			<li><strong>Account Team</strong> — invite colleagues so they can work in the portal too.</li>
		</ol>
		<div class="note">
			<strong>Roles:</strong> The <strong>owner</strong> (the person who registered) and any <strong>admins</strong>
			can add, edit, and remove team members and set the point of contact. <strong>Members</strong> can use
			the app and work on stores but can't change the team. The owner can't be removed.
		</div>
		<h3 id="team">How to add a team member</h3>
		<ol>
			<li>Open <strong>Accounts</strong> in the left menu. The <strong>Account Team</strong> panel on the right lists everyone on your account.</li>
			<li>Click <strong>+ Add Team Member</strong> at the bottom of the panel.</li>
			<li>Fill in their <strong>last name</strong> and <strong>email</strong> (required), plus first name, phone and title if you like.</li>
			<li>Set a starting <strong>password</strong> (at least 8 characters), repeat it, and click <strong>Add Team Member</strong>.</li>
			<li>Share the email and password with them. They can sign in right away at the sign-in screen and change nothing else to get started.</li>
		</ol>
		<figure class="shot">
			<img src="/help/team-panel.jpg" alt="The Accounts page with the Account Team panel and the + Add Team Member button at the bottom right" loading="lazy" />
			<figcaption>Step 1–2: the Account Team panel, with <strong>+ Add Team Member</strong> at the bottom right.</figcaption>
		</figure>
		<figure class="shot">
			<img src="/help/team-add-form.jpg" alt="The Add Team Member form with name, email, phone, title and password fields filled in with sample details" loading="lazy" />
			<figcaption>Step 3–4: fill in the form and click <strong>Add Team Member</strong>. (Sample details shown.)</figcaption>
		</figure>
		<p>To change someone later, click them in the Account Team list to edit their details, set the <strong>Point of Contact</strong> (shown with a ★), or remove them. Only the owner and admins see these options.</p>
		<div class="note">
			Need a separate login for someone? Add them as a team member here instead of creating a second account — that keeps all your stores, cases and payments in one place.
		</div>
	</section>

	<!-- Stores -->
	<section id="stores" class="card">
		<h2>4. Stores &amp; connecting Amazon</h2>
		<p>Each Amazon store you work with lives under the <strong>Stores</strong> tab.</p>
		<ol>
			<li>Click <strong>+ Add Store</strong>, give it a name, choose its marketplaces, and save.</li>
			<li>On the store page, click <strong>Connect via SP-API</strong> to link it to Amazon Seller Central.</li>
			<li>You'll be sent to Amazon to approve access. After you approve, you're brought back here and the store shows a green <strong>Connected</strong> badge.</li>
		</ol>
		<div class="note">
			If the connection doesn't complete, or the badge turns orange/red, just open the store and
			click <strong>Reconnect</strong> to try again. Connecting Amazon lets us pull the information
			we need to work your appeals faster.
		</div>
		<p>
			<strong>SPN access</strong> (Amazon's Service Provider Network) is separate. On the store page, click
			<strong>Connect SPN</strong>, follow the video in Seller Central, then confirm that access is granted.
		</p>
	</section>

	<!-- Documents -->
	<section id="documents" class="card">
		<h2>5. Uploading documents</h2>
		<p>
			We'll request specific documents for a store or a case. Each request appears as a
			<strong>Required File</strong> slot with a short description and the formats we accept.
		</p>
		<ol>
			<li>Open the store or case and find the <strong>Required Files</strong> section.</li>
			<li>Drag a file onto the slot, or click it to browse. Some slots include an <strong>Example</strong> button so you can see what's expected.</li>
			<li>When the upload finishes, the slot turns to <strong>Uploaded</strong> and shows the file name and date.</li>
		</ol>
		<ul>
			<li><strong>Accepted types:</strong> PDF, images (PNG, JPEG, GIF, WebP, HEIC), Word, Excel, TXT, CSV, and ZIP.</li>
			<li><strong>Maximum size:</strong> 25&nbsp;MB per file.</li>
			<li>Click any uploaded file to preview it. Need to swap it? Use <strong>Re-upload</strong>, or <strong>✕ Remove</strong> to clear the slot.</li>
		</ul>
	</section>

	<!-- Services -->
	<section id="services" class="card">
		<h2>6. Buying services</h2>
		<p>You can purchase services for a store directly in the portal.</p>
		<ol>
			<li>Open a store and go to its <strong>Services</strong> list. Search or scroll to find what you need.</li>
			<li>Select one or more services — the running total updates as you go — then click <strong>Continue to checkout</strong>.</li>
			<li>Review the summary, click <strong>Continue to payment</strong>, and enter your card details on the secure payment screen.</li>
			<li>After payment succeeds you'll see a confirmation, and a contract is created under <strong>Payments</strong>. Some services are charged as a deposit now with the balance due when the case is completed — the checkout summary tells you which.</li>
		</ol>
		<div class="note">
			Payments are processed securely by Stripe — we never see or store your full card number.
			Prices are always confirmed by our system before you're charged.
		</div>
	</section>

	<!-- Cases -->
	<section id="cases" class="card">
		<h2>7. Tracking your cases</h2>
		<p>
			A <strong>case</strong> is an appeal or issue we're handling for one of your stores.
			The <strong>Cases</strong> tab lists them all with their status.
		</p>
		<ol>
			<li>Click a case to open its full detail page.</li>
			<li>The <strong>Timeline</strong> shows everything that has happened — status changes, comments, and document uploads.</li>
			<li>Use the <strong>comment box</strong> to message our team. You can format text (bold, lists, links) and post. We'll reply in the same thread.</li>
			<li>If a case needs documents, upload them in its <strong>Required Files</strong> section (see section 5).</li>
		</ol>
		<div class="note">
			You can filter the list by status (Open, In Progress, Waiting, Resolved) to focus on what needs attention. Links in our emails take you straight to the right case.
		</div>

		<h3 id="case-communication">When we need something from you</h3>
		<p>
			When our technician has a question or needs a document, the case changes to
			<strong>Waiting on Client</strong>. It is now your turn. This is how it works:
		</p>
		<ol>
			<li><strong>Open the case</strong> and read the latest message from our team. The top of the case also lists documents and onboarding information that are still missing.</li>
			<li><strong>Answer every question</strong> by replying in the case messages. Your reply should cover everything the technician asked.</li>
			<li><strong>Upload every requested document</strong> in <strong>Required Files</strong> (see <a href="#documents">Uploading documents</a>).</li>
			<li><strong>Provide the onboarding information</strong>, if the case asks for it, and save it.</li>
			<li><strong>Notify the technician.</strong> After you reply, upload a document or save the information, a <em>Thank you for your reply</em> window appears. Click <strong>Notify technician</strong>, and the case changes to <strong>In Progress - Tech</strong>.</li>
		</ol>
		<p>
			If you click <strong>Cancel</strong>, nothing changes: the case stays <strong>Waiting on Client</strong>.
			You can send the notification later with the <strong>Notify technician</strong> button next to the case status.
		</p>
		<div class="note">
			<strong>Is the button greyed out?</strong> It becomes active once you have done at least one of these: replied
			to our latest message, uploaded a requested document or provided the onboarding information. If you
			can't provide a document, reply to explain why, then notify us. Point to, click or tab to the
			<strong>ⓘ</strong> icon next to the button to see your options.
		</div>
		<p>
			If you answer through a one-time upload link or a connected app or assistant, you won't see that window.
			In that case the status changes to <strong>In Progress - Tech</strong> automatically once your message or
			file leaves nothing outstanding: every message answered, every document uploaded and any information provided.
		</p>
	</section>

	<!-- Payments -->
	<section id="payments" class="card">
		<h2>8. Invoices &amp; payments</h2>
		<p>The <strong>Payments</strong> tab shows every purchase and what is still due. It has two lists: <strong>Invoices</strong> (each individual payment) and <strong>Contracts</strong> (the full breakdown of what you bought).</p>
		<ul>
			<li><strong>Paid</strong> — already paid, with the date.</li>
			<li><strong>Ready to pay</strong> — can be paid now. A <strong>Pay</strong> button appears on the row.</li>
			<li><strong>Not Active</strong> — not due yet. Some services are paid as a <strong>deposit</strong> when you order and a <strong>balance</strong> after the case is completed. The balance stays Not Active until then, and we'll let you know when it's ready.</li>
		</ul>

		<h3 id="pay">How to pay</h3>
		<ol>
			<li>From the <strong>Dashboard</strong>, click <strong>View &amp; pay →</strong> on an Outstanding Payment — or open <strong>Payments</strong> and click <strong>Pay</strong> on a Ready-to-pay invoice.</li>
			<li>On the <strong>Pay balance</strong> screen, check the amount. If you pay by <strong>credit or debit card</strong>, a <strong>card processing fee</strong> (charged by Stripe) is shown as a separate line so you can see the exact total before you pay. Other payment methods, such as bank transfer, have <strong>no fee</strong>. Click <em>View full contract details</em> to see what the payment covers.</li>
			<li>Choose your payment method and enter your details on the secure Stripe form.</li>
			<li>Click the pay button. A card payment is confirmed right away, and the invoice changes to <strong>Paid</strong>.</li>
		</ol>
		<p>
			<strong>Bank payments take longer</strong>, usually several business days. The invoice changes to Paid once the money clears; until then
			opening it shows that the payment is processing, so you don't need to pay again. You may first be asked to verify your bank account.
			If a payment fails, the invoice can be paid again.
		</p>
		<div class="note">
			Payments are processed securely by Stripe — we never see or store your full card number. If a payment shows <em>Not Active</em> or "isn't ready to be paid yet", there's nothing to do — it becomes payable once its case is completed or we request payment.
		</div>
	</section>

	<!-- FAQ -->
	<section id="faq" class="card">
		<h2>9. Tips &amp; FAQ</h2>
		<dl class="faq">
			<dt>How do I know what you need from me?</dt>
			<dd>Check the <strong>Pending Files</strong> card and the <strong>Documents Pending</strong> banner on your dashboard — they list every outstanding item with a direct link.</dd>

			<dt>My case says "Waiting on Client". What do I do?</dt>
			<dd>Reply to our latest message and upload the requested documents you have, then click <strong>Notify technician</strong>. See <a href="#case-communication">When we need something from you</a>.</dd>

			<dt>Why can't I click "Notify technician"?</dt>
			<dd>You haven't replied, uploaded a document or provided the information yet. Do any one of these; the <strong>ⓘ</strong> icon next to the button lists your options.</dd>

			<dt>Can I add my teammates?</dt>
			<dd>Yes — an owner or admin can add them under <strong>Accounts → Account Team → + Add Team Member</strong>. See <a href="#team">How to add a team member</a>.</dd>
			<dt>Is there a fee when I pay?</dt>
			<dd>Only card payments carry a processing fee, charged by Stripe and shown on its own line before you confirm. Other payment methods, such as bank transfer, have no fee.</dd>
			<dt>Why can't I pay one of my invoices?</dt>
			<dd>Balances for deposit services are paid after the case is completed. They show as <em>Not Active</em> until then.</dd>

			<dt>My Amazon connection isn't working.</dt>
			<dd>Open the store and click <strong>Reconnect</strong>. If it still fails, contact us and we'll help.</dd>

			<dt>Is my information secure?</dt>
			<dd>Yes. Sign-in is protected, files are stored encrypted, and payments run through Stripe. We never store your full card details.</dd>

			<dt>I still need help.</dt>
			<dd>Leave a comment on the relevant case, or reach out to your Appeals Doctor contact directly.</dd>
		</dl>
	</section>

	<p class="foot">Thanks for working with Appeals Doctor. We're here to help your appeals succeed.</p>
</div>

<style>
	.page {
		flex: 1;
		overflow-y: auto;
		padding: 26px;
		max-width: 900px;
		width: 100%;
		box-sizing: border-box;
	}

	.card {
		background: #fff;
		border: 1px solid var(--grey-line);
		border-radius: var(--radius);
		padding: 22px 26px;
		margin-bottom: 18px;
	}

	.intro h2 { margin-top: 0; }
	.intro p { margin-bottom: 0; }

	h2 {
		font-size: 18px;
		font-weight: 700;
		color: var(--navy);
		margin: 0 0 12px;
	}

	p, li, dd {
		font-size: 14px;
		line-height: 1.6;
		color: var(--navy);
	}

	ol, ul { padding-left: 22px; margin: 10px 0; }
	li { margin-bottom: 7px; }

	/* Table of contents */
	.toc {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
		gap: 10px;
		margin-bottom: 22px;
	}
	.toc-item {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 12px 14px;
		background: #fff;
		border: 1px solid var(--grey-line);
		border-radius: var(--radius-sm);
		text-decoration: none;
		color: var(--navy);
		font-size: 13px;
		font-weight: 600;
		transition: all 0.15s;
	}
	.toc-item:hover {
		border-color: var(--orange);
		background: var(--orange-lt);
	}

	/* Note callout */
	.note {
		background: var(--orange-lt);
		border-left: 3px solid var(--orange);
		border-radius: var(--radius-sm);
		padding: 12px 16px;
		margin: 14px 0;
		font-size: 13.5px;
		line-height: 1.55;
		color: var(--navy);
	}

	/* FAQ */
	.faq { margin: 0; }
	.faq dt {
		font-weight: 700;
		color: var(--navy);
		font-size: 14px;
		margin-top: 14px;
	}
	.faq dt:first-child { margin-top: 0; }
	.faq dd { margin: 4px 0 0; }

	.foot {
		text-align: center;
		color: var(--grey-text);
		font-size: 13px;
		margin: 8px 0 30px;
	}

	h3 { font-size: 15px; font-weight: 700; color: var(--navy); margin: 20px 0 8px; scroll-margin-top: 16px; }
	.shot { margin: 12px 0 16px; }
	.shot img { width: 100%; border: 1px solid var(--grey-line); border-radius: var(--radius-sm); display: block; }
	.shot figcaption { font-size: 12.5px; color: var(--grey-text); margin-top: 6px; }
	section { scroll-margin-top: 16px; }
</style>
