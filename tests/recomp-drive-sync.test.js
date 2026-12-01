import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../drive-sync.js', import.meta.url), 'utf8')
  .replace("var CLIENT_ID = '';", "var CLIENT_ID = 'test-client';");
const API = 'https://www.googleapis.com/drive/v3/files', UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const later = (fn) => setTimeout(fn, 0);
const bytes = (s) => new TextEncoder().encode(s);
const text = (b) => new TextDecoder().decode(b);

// one IndexedDB database holding the game's `files` store, as boot_web.mjs leaves it
function fakeIndexedDB(files) {
  const db = { version: 1, objectStoreNames: { contains: (n) => n === 'files' }, close() {},
    transaction() {
      const tx = {};
      let open = 0;
      const done = () => { if (--open === 0) later(() => tx.oncomplete && tx.oncomplete()); };
      const request = (fn) => { const req = {}; open += 1; later(() => { fn(req); done(); }); return req; };
      tx.objectStore = () => ({
        put: (value, key) => request(() => files.set(key, value)),
        delete: (key) => request(() => files.delete(key)),
        getAllKeys: () => request((req) => { req.result = [...files.keys()]; req.onsuccess && req.onsuccess(); }),
        openCursor: () => request((req) => {
          const entries = [...files.entries()];
          let i = 0;
          const step = () => {
            req.result = i < entries.length ? { key: entries[i][0], value: entries[i][1], continue: () => { i += 1; later(step); } } : null;
            req.onsuccess();
          };
          step();
        }),
      });
      return tx;
    } };
  return { open: () => { const req = { result: db }; later(() => req.onsuccess()); return req; } };
}

// appDataFolder files: id -> { name, appProperties, body }
function fakeDrive(stored, calls) {
  let next = stored.size;
  return async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push(`${method} ${url.replace(API, 'API').replace(UPLOAD, 'UPLOAD').split('?')[0]}`);
    assert.equal(init.headers.Authorization, 'Bearer token');
    if (url.startsWith(UPLOAD)) {
      const boundary = /boundary=(.*)$/.exec(init.headers['Content-Type'])[1];
      const [meta, body] = init.body.split('--' + boundary).slice(1, 3).map((part) => JSON.parse(part.split('\r\n\r\n')[1]));
      const id = method === 'PATCH' ? /files\/([^?]+)/.exec(url)[1] : String(++next);
      stored.set(id, { ...stored.get(id), ...meta, body });
      return Response.json({ id });
    }
    const media = /files\/([^?]+)\?alt=media/.exec(url);
    if (media) return Response.json(stored.get(media[1]).body);
    const name = /name='([^']+)'/.exec(decodeURIComponent(url))[1];
    return Response.json({ files: [...stored].filter(([, f]) => f.name === name).map(([id, f]) => ({ id, appProperties: f.appProperties })) });
  };
}

async function page({ files = new Map(), drive = new Map(), storage = {}, confirm = () => assert.fail('unexpected confirm') } = {}) {
  const calls = [], local = new Map(Object.entries(storage));
  const ctx = {
    console, Promise, Set, Uint8Array, TextEncoder, Response, JSON, Date, Math, Array, Object, String,
    crypto: globalThis.crypto, btoa, atob, setTimeout, clearTimeout, setInterval: () => 0,
    navigator: { onLine: true }, indexedDB: fakeIndexedDB(files), fetch: fakeDrive(drive, calls), confirm,
    localStorage: { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v), removeItem: (k) => local.delete(k) },
    document: { addEventListener() {} }, location: { reload() { ctx.reloaded = true; } },
  };
  ctx.window = ctx;
  vm.runInNewContext(source, ctx);
  await ctx.isaacDriveReady;
  return { ctx, calls, files, drive, state: () => JSON.parse(local.get('isaac-drive') || 'null') };
}
const save = (s) => ({ src: 'persistentgamedata1.dat', bytes: bytes(s) });
const signedIn = (base) => ({ 'isaac-drive': JSON.stringify({ on: true, base }), 'isaac-drive-token': JSON.stringify({ token: 'token', expires: Date.now() + 3600e3 }) });
const KEY = 'c:/save/persistentgamedata1.dat', OPTIONS = 'c:/save/options.ini';

test('the first sync uploads the saves, leaving the per-device options out', async () => {
  const files = new Map([[KEY, save('run A')], [OPTIONS, save('touch')]]);
  const p = await page({ files });
  await p.ctx.isaacDriveSync.sync('token');
  assert.deepEqual(p.calls, ['GET API', 'POST UPLOAD']);
  const [uploaded] = p.drive.values();
  assert.equal(uploaded.name, 'isaac-saves.json');
  assert.deepEqual(uploaded.parents, ['appDataFolder']);
  assert.deepEqual(uploaded.body.files.map((f) => [f.key, atob(f.base64)]), [[KEY, 'run A']]);
  assert.equal(p.state().base, uploaded.appProperties.hash);
  // nothing changed: the next sync only looks
  await p.ctx.isaacDriveSync.sync('token');
  assert.deepEqual(p.calls.slice(2), ['GET API']);
});

test('saves changed on Drive are in the store before the game boots, options kept', async () => {
  const GONE = 'c:/save/gamestate2.dat';
  const first = await page({ files: new Map([[KEY, save('old')], [GONE, save('finished run')]]) });
  await first.ctx.isaacDriveSync.sync('token');
  const base = first.state().base;
  first.files.set(KEY, save('new from phone'));
  first.files.set('c:/save/gamestate1.dat', save('mid run'));
  first.files.delete(GONE);
  await first.ctx.isaacDriveSync.sync('token');
  // the other device: still at the last sync, an options file of its own, signed in within the hour
  const p = await page({ files: new Map([[KEY, save('old')], [GONE, save('finished run')], [OPTIONS, save('keyboard')]]), drive: first.drive, storage: signedIn(base) });
  assert.deepEqual([...p.files.keys()].sort(), ['c:/save/gamestate1.dat', OPTIONS, KEY].sort());
  assert.equal(text(p.files.get(KEY).bytes), 'new from phone');
  assert.equal(text(p.files.get(OPTIONS).bytes), 'keyboard');
  assert.equal(p.state().base, first.state().base);
  assert.equal(p.ctx.reloaded, undefined);
});

test('a local autosave is pushed over the file the last sync left', async () => {
  const p = await page({ files: new Map([[KEY, save('floor 1')]]) });
  await p.ctx.isaacDriveSync.sync('token');
  p.files.set(KEY, save('floor 2'));
  await p.ctx.isaacDriveSync.sync('token');
  assert.deepEqual(p.calls.slice(2), ['GET API', 'PATCH UPLOAD/1']);
  assert.equal(atob(p.drive.get('1').body.files[0].base64), 'floor 2');
});

for (const useDrive of [true, false]) {
  test(`both sides changed: ${useDrive ? 'Drive' : 'this device'} wins and the other is backed up`, async () => {
    const other = await page({ files: new Map([[KEY, save('drive run')]]) });
    await other.ctx.isaacDriveSync.sync('token');
    const asked = [];
    const p = await page({ files: new Map([[KEY, save('device run')]]), drive: other.drive, confirm: (m) => { asked.push(m); return useDrive; } });
    await p.ctx.isaacDriveSync.sync('token');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(asked.length, useDrive ? 2 : 1);  // after the boot, taking Drive's saves also asks to restart
    const byName = Object.fromEntries([...p.drive.values()].map((f) => [f.name, atob(f.body.files[0].base64)]));
    assert.deepEqual(byName, useDrive
      ? { 'isaac-saves.json': 'drive run', 'isaac-saves-backup.json': 'device run' }
      : { 'isaac-saves.json': 'device run', 'isaac-saves-backup.json': 'drive run' });
    assert.equal(text(p.files.get(KEY).bytes), useDrive ? 'drive run' : 'device run');
    assert.equal(p.ctx.reloaded, useDrive ? true : undefined);
  });
}
