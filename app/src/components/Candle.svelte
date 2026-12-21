<script lang="ts">
  let { size = 64 }: { size?: number } = $props();
</script>

<svg width={size} height={size * 1.4} viewBox="0 0 64 90" aria-hidden="true">
  <defs>
    <radialGradient id="halo" cx="50%" cy="35%" r="50%">
      <stop offset="0%" stop-color="#ffd28a" stop-opacity="0.55" />
      <stop offset="100%" stop-color="#ffb65c" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="flame" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#fff6dc" />
      <stop offset="45%" stop-color="#ffd28a" />
      <stop offset="100%" stop-color="#f59a35" />
    </linearGradient>
    <linearGradient id="wax" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#e9dcc6" />
      <stop offset="60%" stop-color="#fbf3e4" />
      <stop offset="100%" stop-color="#d8c7ab" />
    </linearGradient>
  </defs>
  <circle cx="32" cy="26" r="30" fill="url(#halo)" class="flicker" />
  <g class="flicker">
    <path d="M32 6 C 40 18, 41 26, 32 36 C 23 26, 24 18, 32 6 Z" fill="url(#flame)" />
    <path d="M32 20 C 35 25, 35 29, 32 33 C 29 29, 29 25, 32 20 Z" fill="#fffaf0" opacity="0.9" />
  </g>
  <rect x="31" y="34" width="2" height="6" rx="1" fill="#3a2a1c" />
  <rect x="20" y="40" width="24" height="46" rx="5" fill="url(#wax)" />
  <path d="M20 46 q 4 6 8 0 q 4 -6 8 2 q 4 6 8 -2" fill="none" stroke="#fffaf0" stroke-opacity="0.5" stroke-width="2" />
</svg>
