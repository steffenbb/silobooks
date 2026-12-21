/** Whether the device has a connection, reactive. */
export const net = $state({ online: typeof navigator === 'undefined' ? true : navigator.onLine });

if (typeof window !== 'undefined') {
  addEventListener('online', () => (net.online = true));
  addEventListener('offline', () => (net.online = false));
}
