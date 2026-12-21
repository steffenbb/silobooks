<script lang="ts">
  import { buzz } from '../lib/haptics.ts';
  let { checked = $bindable(false), label, onchange }: { checked?: boolean; label: string; onchange?: (v: boolean) => void } = $props();
</script>

<button
  role="switch"
  aria-checked={checked}
  aria-label={label}
  class="relative h-[1.9rem] w-[3.2rem] shrink-0 rounded-full transition-colors duration-300 {checked ? 'bg-ember-500' : 'bg-cream-50/15'}"
  onclick={() => {
    checked = !checked;
    buzz('selection');
    onchange?.(checked);
  }}
>
  <span class="absolute top-[3px] left-[3px] h-6 w-6 rounded-full bg-white shadow-md transition-transform duration-300 ease-spring {checked ? 'translate-x-[1.3rem]' : ''}"></span>
</button>
