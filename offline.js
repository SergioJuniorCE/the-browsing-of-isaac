const button = document.querySelector('#offline-download');
const status = document.querySelector('#offline-status');
const data = window.__isaacPortableData;
const setup = new URLSearchParams(location.search).get('offline') === '1';
if (setup) {
  for (const id of ['bar', 'percentage', 'status']) document.getElementById(id).hidden = true;
  document.querySelector('#overlay').setAttribute('aria-busy', 'false');
  document.querySelector('#offline-play').hidden = false;
}

async function enableDownload() {
  const registration = await navigator.serviceWorker.register('./offline-worker.js');
  await navigator.serviceWorker.ready;
  const cache = await caches.open('isaac-offline-data:' + registration.scope);
  const chunks = data.streams.flatMap(stream => stream.stored.map((size, index) => {
    const hash = stream.v[index];
    const url = new URL((stream.base || data.base) + '/' + stream.tag + index + '.bin', document.baseURI);
    url.searchParams.set('v', hash);
    return { url: url.href, size, hash };
  }));
  const total = chunks.reduce((sum, chunk) => sum + chunk.size, 0);
  const mb = bytes => Math.round(bytes / 1e6) + ' MB';

  async function remaining() {
    const saved = new Set((await cache.keys()).map(key => key.url));
    return chunks.filter(chunk => !saved.has(chunk.url));
  }

  function ready() {
    status.textContent = 'Ready to play offline';
    button.hidden = true;
  }

  const missing = await remaining();
  if (!missing.length) return ready();
  button.textContent = missing.length === chunks.length
    ? 'Download for offline play (' + mb(total) + ')'
    : 'Resume offline download';
  button.hidden = false;
  button.onclick = async () => {
    if (!setup) {
      location.assign('?offline=1');
      return;
    }
    button.disabled = true;
    try {
      await navigator.storage?.persist?.().catch(() => false);
      const pending = await remaining();
      let saved = total - pending.reduce((sum, chunk) => sum + chunk.size, 0);
      for (const chunk of pending) {
        status.textContent = mb(saved) + ' of ' + mb(total) + ' saved';
        const response = await fetch(chunk.url);
        if (response.status !== 200) throw new Error('Download returned HTTP ' + response.status);
        const bytes = await response.arrayBuffer();
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const hash = Array.from(digest.slice(0, 4), byte => byte.toString(16).padStart(2, '0')).join('');
        if (bytes.byteLength !== chunk.size || hash !== chunk.hash) throw new Error('Game file verification failed');
        await cache.put(chunk.url, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));
        saved += chunk.size;
      }
      ready();
    } catch (error) {
      status.textContent = error.name === 'QuotaExceededError' ? 'Device storage is full.' : error.message;
      button.textContent = 'Resume offline download';
      button.disabled = false;
    }
  };
}

if (data?.base && 'serviceWorker' in navigator) {
  enableDownload().catch(error => { status.textContent = 'Offline setup unavailable: ' + error.message; });
} else if (setup) {
  status.textContent = 'Offline downloads require a browser with service worker support over HTTPS.';
}
