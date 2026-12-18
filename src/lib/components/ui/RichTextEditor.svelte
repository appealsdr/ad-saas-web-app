<script lang="ts">
	/**
	 * Lightweight rich-text editor (contenteditable + formatting toolbar).
	 * Two-way binds `value` as HTML. Output is sanitized server-side on submit,
	 * so this only needs to produce reasonable HTML.
	 */
	import { onMount, createEventDispatcher } from 'svelte';

	export let value = '';
	export let placeholder = 'Write a message…';
	/** When true, plain Enter fires the `submit` event instead of a newline (Shift+Enter still inserts one). */
	export let submitOnEnter = false;
	/** People that can be tagged (@). Empty hides the picker. */
	export let mentions: { contactId: string; name: string }[] = [];

	const dispatch = createEventDispatcher<{ submit: void }>();

	let editor: HTMLDivElement;

	onMount(() => {
		if (value) editor.innerHTML = value;
	});

	function sync() {
		value = editor.innerHTML;
	}

	function exec(command: string, arg?: string) {
		editor.focus();
		document.execCommand(command, false, arg);
		sync();
	}

	function addLink() {
		const url = prompt('Link URL (https://…):');
		if (url) exec('createLink', url);
	}

	// ── @mentions: a chip <span class="mention" data-contact=…>@Name</span> the server turns into a tag ──
	let mentionOpen = false;
	let savedRange: Range | null = null;

	function saveRange() {
		const sel = window.getSelection();
		if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) savedRange = sel.getRangeAt(0).cloneRange();
	}
	function openMentions() {
		if (!mentions.length) return;
		saveRange();
		mentionOpen = !mentionOpen;
	}
	function insertMention(m: { contactId: string; name: string }) {
		editor.focus();
		const sel = window.getSelection();
		sel?.removeAllRanges();
		const range = savedRange ?? (() => { const r = document.createRange(); r.selectNodeContents(editor); r.collapse(false); return r; })();
		sel?.addRange(range);
		const chip = document.createElement('span');
		chip.className = 'mention';
		chip.setAttribute('data-contact', m.contactId);
		chip.contentEditable = 'false';
		chip.textContent = '@' + m.name;
		range.deleteContents();
		range.insertNode(chip);
		const space = document.createTextNode('\u00a0');
		chip.after(space);
		range.setStartAfter(space);
		range.collapse(true);
		sel?.removeAllRanges();
		sel?.addRange(range);
		mentionOpen = false;
		sync();
	}

	function handleKeydown(e: KeyboardEvent) {
		if (mentions.length && e.key === '@') {
			e.preventDefault();
			openMentions();
			return;
		}
		if (mentionOpen && e.key === 'Escape') mentionOpen = false;
		if (submitOnEnter && e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			dispatch('submit');
		}
	}

	// Clear the editor when the bound value is reset externally (e.g. after send).
	$: if (editor && value === '' && editor.innerHTML !== '') editor.innerHTML = '';
</script>

<div class="rte">
	<div class="rte-toolbar">
		<button type="button" title="Bold" on:click={() => exec('bold')}><b>B</b></button>
		<button type="button" title="Italic" on:click={() => exec('italic')}><i>I</i></button>
		<button type="button" title="Underline" on:click={() => exec('underline')}><u>U</u></button>
		<span class="rte-sep"></span>
		<button type="button" title="Bulleted list" on:click={() => exec('insertUnorderedList')}>• List</button>
		<button type="button" title="Numbered list" on:click={() => exec('insertOrderedList')}>1. List</button>
		<button type="button" title="Add link" on:click={addLink}>Link</button>
		<button type="button" title="Clear formatting" on:click={() => exec('removeFormat')}>Clear</button>
		{#if mentions.length}
			<span class="rte-sep"></span>
			<span class="rte-mention-wrap">
				<button type="button" title="Tag someone" aria-haspopup="listbox" aria-expanded={mentionOpen} on:mousedown|preventDefault={openMentions}>@ Tag</button>
				{#if mentionOpen}
					<ul class="rte-mentions" role="listbox">
						{#each mentions as m (m.contactId)}
							<li><button type="button" role="option" aria-selected="false" on:mousedown|preventDefault={() => insertMention(m)}>{m.name}</button></li>
						{/each}
					</ul>
				{/if}
			</span>
		{/if}
	</div>
	<div
		class="rte-editor"
		contenteditable="true"
		bind:this={editor}
		on:input={sync}
		on:keydown={handleKeydown}
		data-placeholder={placeholder}
		role="textbox"
		aria-multiline="true"
		tabindex="0"
	></div>
	{#if $$slots.actions}
		<!-- Footer inside the box (e.g. the Send button), Slack-style. -->
		<div class="rte-footer"><slot name="actions" /></div>
	{/if}
</div>

<style>
	.rte {
		border: 1.5px solid var(--grey-line);
		border-radius: 9px;
		overflow: hidden;
		transition: border-color 0.2s;
	}
	.rte:focus-within {
		border-color: var(--orange);
	}
	.rte-toolbar {
		display: flex;
		align-items: center;
		gap: 2px;
		padding: 5px 6px;
		border-bottom: 1px solid var(--grey-line);
		background: var(--grey-bg);
		flex-wrap: wrap;
	}
	.rte-toolbar button {
		background: none;
		border: none;
		border-radius: 6px;
		padding: 4px 8px;
		font-size: 12px;
		color: var(--navy);
		cursor: pointer;
		line-height: 1;
		transition: background 0.15s;
	}
	.rte-toolbar button:hover {
		background: var(--grey-line);
	}
	.rte-mention-wrap { position: relative; }
	.rte-mentions { position: absolute; z-index: 20; top: 100%; left: 0; margin: 4px 0 0; padding: 4px; list-style: none; min-width: 180px; max-height: 200px; overflow-y: auto; background: white; border: 1px solid var(--grey-line); border-radius: 8px; box-shadow: 0 6px 18px rgba(0,0,0,.12); }
	.rte-mentions button { display: block; width: 100%; text-align: left; padding: 6px 8px; font-size: 12px; }
	.rte-editor :global(.mention) { background: #e8eefb; color: var(--navy); border-radius: 4px; padding: 0 4px; font-weight: 600; }
	.rte-sep {
		width: 1px;
		height: 16px;
		background: var(--grey-line);
		margin: 0 4px;
	}
	.rte-editor {
		min-height: 64px;
		max-height: 180px;
		overflow-y: auto;
		padding: 10px 13px;
		font-size: 13px;
		line-height: 1.45;
		color: var(--navy-dark);
		outline: none;
	}
	.rte-editor:empty::before {
		content: attr(data-placeholder);
		color: var(--grey-text);
	}
	.rte-footer {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 4px 8px 8px 13px;
	}
	.rte-editor :global(ul),
	.rte-editor :global(ol) {
		margin: 4px 0;
		padding-left: 22px;
	}
	.rte-editor :global(a) {
		color: var(--orange-dk);
		text-decoration: underline;
	}
</style>
