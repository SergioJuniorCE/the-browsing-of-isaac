// Google Drive save sync. The save store (IndexedDB isaac-saves/files) is mirrored
// to one file in the player's hidden Drive app folder, in the Saves menu's JSON
// export format. A classic script in <head>: the page's loader waits for
// window.isaacDriveReady, so a newer Drive save is in the store before the engine
// reads it. Afterwards each autosave is pushed while the sign-in (one hour, the
// limit of a browser-only Google token) lasts; past that a tap renews it.
(function () {
  var CLIENT_ID = '';  // OAuth web client id; empty turns the feature off
  var SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  var API = 'https://www.googleapis.com/drive/v3/files', UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
  var NAME = 'isaac-saves.json', BACKUP = 'isaac-saves-backup.json';
  var STATE = 'isaac-drive', TOKEN = 'isaac-drive-token';
  var synced = function (key) { return !/options\.ini$/i.test(key); };  // options stay per device: touch and keyboard differ

  function load(key) { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; } }
  function keep(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
  var state = load(STATE), booted = false, busy = null, attention = '';

  // ---- the local store -------------------------------------------------------
  function openDb(version) {
    return new Promise(function (resolve, reject) {
      var req = version ? indexedDB.open('isaac-saves', version) : indexedDB.open('isaac-saves');
      req.onupgradeneeded = function () { if (!req.result.objectStoreNames.contains('files')) req.result.createObjectStore('files'); };
      req.onsuccess = function () {
        var db = req.result;
        db.onversionchange = function () { db.close(); };
        if (db.objectStoreNames.contains('files')) return resolve(db);
        var next = db.version + 1;
        db.close();
        openDb(next).then(resolve, reject);
      };
      req.onerror = function () { reject(req.error); };
    });
  }
  function readLocal() {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var out = [], req = db.transaction('files').objectStore('files').openCursor();
        req.onsuccess = function () {
          var c = req.result;
          if (!c) { db.close(); out.sort(function (a, b) { return a.key < b.key ? -1 : 1; }); return resolve(out); }
          if (synced(c.key)) out.push({ key: c.key, src: c.value.src || '', base64: b64(c.value.bytes) });
          c.continue();
        };
        req.onerror = function () { db.close(); reject(req.error); };
      });
    });
  }
  function writeLocal(files) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('files', 'readwrite'), st = tx.objectStore('files'), keys = st.getAllKeys();
        keys.onsuccess = function () {
          var wanted = new Set(files.map(function (f) { return f.key; }));
          keys.result.forEach(function (key) { if (synced(key) && !wanted.has(key)) st.delete(key); });
          files.forEach(function (f) { st.put({ src: f.src, bytes: unb64(f.base64) }, f.key); });
        };
        tx.oncomplete = function () { db.close(); resolve(); };
        tx.onerror = tx.onabort = function () { db.close(); reject(tx.error); };
      });
    });
  }
  function b64(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function unb64(text) { return Uint8Array.from(atob(text), function (c) { return c.charCodeAt(0); }); }
  function hashOf(files) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(files))).then(function (d) {
      return Array.from(new Uint8Array(d), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }

  // ---- Google ----------------------------------------------------------------
  function savedToken() { var t = load(TOKEN); return t.token && t.expires > Date.now() + 60e3 ? t.token : null; }
  var gis = null;
  function loadGis() {
    gis = gis || new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.onload = resolve;
      s.onerror = function () { gis = null; reject(new Error('Google sign-in did not load')); };
      document.head.appendChild(s);
    });
    return gis;
  }
  function signIn() {  // from a tap: the sign-in window needs one
    return loadGis().then(function () {
      return new Promise(function (resolve, reject) {
        google.accounts.oauth2.initTokenClient({
          client_id: CLIENT_ID, scope: SCOPE,
          callback: function (r) {
            if (r.error) return reject(new Error('Google sign-in: ' + r.error));
            keep(TOKEN, { token: r.access_token, expires: Date.now() + r.expires_in * 1000 });
            resolve(r.access_token);
          },
          error_callback: function (e) { reject(new Error('Google sign-in: ' + e.type)); },
        }).requestAccessToken({ prompt: state.on ? '' : 'consent' });
      });
    });
  }
  function drive(token, url, init) {
    init = init || {};
    init.headers = Object.assign({ Authorization: 'Bearer ' + token }, init.headers);
    return fetch(url, init).then(function (r) {
      if (r.status === 401) { localStorage.removeItem(TOKEN); throw new Error('the Google sign-in expired'); }
      if (!r.ok) throw new Error('Google Drive answered HTTP ' + r.status);
      return r;
    });
  }
  function find(token, name) {
    var q = encodeURIComponent("name='" + name + "'");
    return drive(token, API + '?spaces=appDataFolder&fields=files(id,appProperties)&q=' + q)
      .then(function (r) { return r.json(); }).then(function (j) { return j.files[0]; });
  }
  function upload(token, name, files, hash, id) {
    var meta = id ? { appProperties: { hash: hash } } : { name: name, parents: ['appDataFolder'], appProperties: { hash: hash } };
    var doc = { format: 'isaac-recomp-saves/1', exported: new Date().toISOString(), files: files };
    var b = 'isaac-' + Math.random().toString(36).slice(2);
    var body = '--' + b + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) +
      '\r\n--' + b + '\r\nContent-Type: application/json\r\n\r\n' + JSON.stringify(doc) + '\r\n--' + b + '--';
    return drive(token, UPLOAD + (id ? '/' + id : '') + '?uploadType=multipart',
      { method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body: body });
  }
  function download(token, id) {
    return drive(token, API + '/' + id + '?alt=media').then(function (r) { return r.json(); }).then(function (doc) {
      if (!doc || !Array.isArray(doc.files)) throw new Error('the Drive save file is not a saves export');
      return doc.files.filter(function (f) { return synced(f.key); })
        .map(function (f) { return { key: f.key, src: f.src || '', base64: f.base64 }; })
        .sort(function (a, b) { return a.key < b.key ? -1 : 1; });
    });
  }
  function backup(token, files, hash) {
    return find(token, BACKUP).then(function (old) { return upload(token, BACKUP, files, hash, old && old.id); });
  }

  // Three-way: `state.base` is the saves both sides had at the last sync, so the
  // side that still matches it is the one that did not change.
  function sync(token) {
    return readLocal().then(function (local) {
      return Promise.all([hashOf(local), find(token, NAME)]).then(function (got) {
        var localHash = got[0], remote = got[1], remoteHash = remote && remote.appProperties && remote.appProperties.hash;
        var push = function () { return upload(token, NAME, local, localHash, remote && remote.id).then(function () { return localHash; }); };
        var pull = function () {
          return download(token, remote.id).then(function (files) {
            if (booted && !window.confirm('Newer saves are on Google Drive. Load them now? The game restarts.')) return state.base;
            return writeLocal(files).then(function () {
              if (booted) setTimeout(function () { location.reload(); }, 0);
              return hashOf(files);
            });
          });
        };
        if (remoteHash === localHash) return localHash;
        if (!remote || remoteHash === state.base) return push();
        if (localHash === state.base || !local.length) return pull();
        // both changed since the last sync, or this device never synced
        if (window.confirm('This device and Google Drive have different saves.\n\nOK: use the Google Drive saves\nCancel: keep this device\'s saves\n\nThe other copy is kept in Google Drive as ' + BACKUP + '.')) {
          return backup(token, local, localHash).then(pull);
        }
        return download(token, remote.id).then(function (files) { return backup(token, files, remoteHash); }).then(push);
      });
    }).then(function (base) {
      state = { on: true, base: base };
      keep(STATE, state);
    });
  }

  // ---- when it runs ------------------------------------------------------------
  var button = null;
  function show(text) {
    attention = text;
    if (!button) return;
    var overlay = document.getElementById('overlay');
    button.textContent = text || 'Saves synced with Google Drive';
    button.disabled = !!busy;
    button.hidden = !(text || (overlay && !overlay.hidden));
  }
  function run(fromTap) {
    if (busy) return busy;
    var token = savedToken();
    if (!token && !fromTap) { show(state.on ? 'Sync saves with Google Drive' : attention); return Promise.resolve(); }
    show('Syncing saves...');
    busy = (token ? Promise.resolve(token) : signIn()).then(sync).then(function () {
      busy = null; show('');
    }, function (e) {
      busy = null; show('Save sync failed (' + e.message + '). Tap to retry');
    });
    return busy;
  }
  window.isaacDriveSync = { run: run, sync: sync, readLocal: readLocal, writeLocal: writeLocal };

  var on = CLIENT_ID && typeof indexedDB !== 'undefined' && window.crypto && crypto.subtle;
  var first = on && state.on && savedToken() && navigator.onLine ? run(false) : Promise.resolve();
  // a slow network does not hold the game: the boot goes ahead, and a late pull asks to restart
  window.isaacDriveReady = Promise.race([first, new Promise(function (r) { setTimeout(r, 8000); })])
    .then(function () { booted = true; });
  if (!on) return;

  document.addEventListener('DOMContentLoaded', function () {
    button = document.createElement('button');
    button.id = 'drive-btn';
    button.type = 'button';
    button.onclick = function () { run(true); };
    document.body.appendChild(button);
    var overlay = document.getElementById('overlay');
    if (overlay) new MutationObserver(function () { show(attention); }).observe(overlay, { attributes: true, attributeFilter: ['hidden'] });
    show(busy ? 'Syncing saves...' : state.on && savedToken() ? attention : 'Sync saves with Google Drive');
    if (navigator.onLine) loadGis().catch(function () {});  // ready before a tap, so the sign-in window is not blocked
  });

  // an autosave: the game counts what it persisted (boot_web.mjs)
  var seen = -1, quiet = null;
  setInterval(function () {
    var s = window.isaacSaveStats && window.isaacSaveStats();
    if (!s || !state.on) return;
    var n = s.persisted + s.unlinked;
    if (seen >= 0 && n !== seen && !s.pending) { clearTimeout(quiet); quiet = setTimeout(function () { run(false); }, 3000); }
    seen = n;
  }, 2000);
})();
