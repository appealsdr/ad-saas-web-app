<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
</script>

<a class="feedback-btn" href="/feedback" aria-label="Leave feedback" title="Leave feedback">
	<Icon name="megaphone" size={16} />
	<span class="feedback-label">Feedback</span>
</a>

<style>
	.feedback-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 6px;
		padding: 6px 10px;
		border-radius: 8px;
		color: var(--navy);
		text-decoration: none;
	}
	.feedback-btn:hover { background: var(--grey-bg, #f3f4f6); }
	.feedback-label { font-size: 13px; font-weight: 600; }
	@media (max-width: 640px) { .feedback-label { display: none; } }
</style>
