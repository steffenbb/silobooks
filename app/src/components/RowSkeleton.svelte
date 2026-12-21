<script lang="ts">
  /** A list row while its book loads: cover and two lines, shimmering. */
  let { count = 1 }: { count?: number } = $props();
</script>

{#each Array(count) as _, i (i)}
  <div class="flex items-center gap-3.5 px-2 py-2" aria-hidden="true" style="opacity: {1 - i * 0.12}">
    <div class="shimmer h-[4.5rem] w-[4.5rem] shrink-0 rounded-xl"></div>
    <div class="min-w-0 flex-1">
      <div class="shimmer h-3.5 w-3/4 rounded"></div>
      <div class="shimmer mt-2.5 h-3 w-1/2 rounded"></div>
      <div class="shimmer mt-2.5 h-1 w-28 rounded-full"></div>
    </div>
  </div>
{/each}
