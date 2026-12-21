<script lang="ts">
  let { value = 0, class: cls = '' }: { value?: number; class?: string } = $props();
</script>

<div class="h-1 overflow-hidden rounded-full bg-cream-50/12 {cls}">
  <div
    class="h-full rounded-full bg-gradient-to-r from-ember-400 to-ember-600 transition-[width] duration-500"
    style:width="{Math.max(2, Math.min(100, value * 100))}%"
  ></div>
</div>
