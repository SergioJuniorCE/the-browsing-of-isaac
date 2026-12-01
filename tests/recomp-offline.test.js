import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

const app = readFileSync(new URL('../offline.js', import.meta.url), 'utf8');
const worker = readFileSync(new URL('../offline-worker.js', import.meta.url), 'utf8');
const scope = 'https://example.test/fork/';

test('an interrupted offline download resumes with verified chunks only', async () => {
  const parts = ['hello', 'world'];
  const stream = { tag: 'a', stored: [5, 5], v: parts.map(s => createHash('sha256').update(s).digest('hex').slice(0, 8)) };
  const base = 'https://cdn.jsdelivr.net/gh/example/release@commit';
  const urls = parts.map((_, i) => base + '/a' + i + '.bin?v=' + stream.v[i]);
  const saved = new Map();
  const requested = [];
  const cache = { keys: () => [...saved.keys()].map(url => ({url})), put: (url, response) => saved.set(url, response) };
  const download = { hidden: true }, status = {};
  const nodes = { '#offline-download': download, '#offline-status': status, '#overlay': { setAttribute() {} }, '#offline-play': {} };
  let corrupt = true;
  const context = {
    URL, URLSearchParams, Response, Uint8Array, crypto: globalThis.crypto,
    location: {search: '?offline=1'}, window: {__isaacPortableData: {base, streams: [stream]}},
    document: {baseURI: scope, querySelector: id => nodes[id], getElementById: () => ({})},
    navigator: {serviceWorker: {register: async () => ({scope}), ready: Promise.resolve()}, storage: {}},
    caches: {open: async () => cache}, fetch: async url => {
      requested.push(url);
      return new Response(corrupt && url === urls[1] ? 'wrong' : parts[urls.indexOf(url)]);
    },
  };
  vm.runInNewContext(app, context);
  await new Promise(resolve => setImmediate(resolve));
  await download.onclick();
  assert.deepEqual([...saved.keys()], urls.slice(0, 1));
  assert.match(status.textContent, /verification failed/);
  corrupt = false;
  await download.onclick();
  assert.deepEqual(requested, [urls[0], urls[1], urls[1]]);
  assert.equal(status.textContent, 'Ready to play offline');
  assert.deepEqual(await Promise.all([...saved.values()].map(r => r.text())), parts);
});

test('offline archive requests preserve version and return the requested bytes', async () => {
  const url = 'https://cdn.jsdelivr.net/gh/example/release@commit/b0.bin?v=12345678';
  const handlers = {};
  const cache = { match: key => key === url ? new Response('abcdefgh') : undefined };
  const context = {
    URL, Request, Response, self: {registration: { scope }, location: new URL(scope), addEventListener: (key, fn) => {handlers[key] = fn;}},
    caches: {open: async () => cache}, fetch: async () => new Response(null, {status: 503}),
  };
  vm.runInNewContext(worker, context);
  async function read(key, range) {
    let response;
    handlers.fetch({request: new Request(key, {headers: range ? {Range: range} : {}}), respondWith: r => {response = r;}});
    return response;
  }
  const partial = await read(url + '&w=2-4', 'bytes=2-4');
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('Content-Range'), 'bytes 2-4/8');
  assert.equal(await partial.text(), 'cde');
  assert.equal(await (await read(url)).text(), 'abcdefgh');
  assert.equal((await read(url, 'bytes=8-')).status, 416);
  assert.equal((await read(url.replace('12345678', 'other'))).status, 503);
});
