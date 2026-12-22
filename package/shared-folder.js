// shared-folder.js: optional self-hosted shared folder for Open / Import and Save / Export.
// Runs after home-folder-sync.js and boolean3d-folder.js. When the linked home-sync backend exposes
// /shared/{list,read,write,mkdir} (configured via homeSync.sharedDir in the helper), this script:
//   - intercepts Open / Import file pickers to browse the shared folder alongside "This computer…";
//   - writes back in-place saves (Ctrl+S) of files opened from the shared folder;
//   - intercepts Save / Export downloads (/home/web_user/Downloads/) with a Save dialog offering
//     Save to shared folder (with filename + subfolder picker), Download to computer, or Both.
// When the backend does not expose /shared/list (e.g. standard cloud accounts or sharedDir unset),
// everything falls through unchanged to boolean3d-folder.js and native browser downloads.
(function () {
  if (typeof Module === 'undefined' || typeof HTMLInputElement === 'undefined') return;
  var APP = (location.pathname.split('/')[1] || 'slicer').replace(/[^\w-]/g, '');
  var ACCENT = { bambu: '#00ae42', orca: '#009688' }[APP] || '#2f6fde';
  var UPLOADS = '/home/web_user/Uploads';
  var DOWNLOADS = '/home/web_user/Downloads';
  var KEY_LINK = 'b3d-slicer-home';
  var KEY_OPENED = 'b3d-shared-opened-' + APP;
  var KEY_LASTDIR = 'b3d-shared-lastdir-' + APP;

  var prevClick = HTMLInputElement.prototype.click;
  var nativeClick = HTMLElement.prototype.click;
  var bypass = false;

  var enabled = null;   // null = probing, true = active, false = unavailable
  var label = 'Shared folder';
  var probePromise = null;

  function linked() { return !!(Module.b3dHome && Module.b3dHome.linked && Module.b3dHome.linked()); }
  function getLink() {
    try {
      var l = JSON.parse(localStorage.getItem(KEY_LINK) || 'null');
      return l && l.key && /^https?:\/\//.test(l.door || '') ? l : null;
    } catch (e) { return null; }
  }
  function getLastDir() { try { return localStorage.getItem(KEY_LASTDIR) || ''; } catch (e) { return ''; } }
  function setLastDir(d) { try { localStorage.setItem(KEY_LASTDIR, d || ''); } catch (e) {} }

  function loadOpened() {
    try { return JSON.parse(localStorage.getItem(KEY_OPENED) || '{}') || {}; } catch (e) { return {}; }
  }
  function saveOpened(map) {
    try { localStorage.setItem(KEY_OPENED, JSON.stringify(map)); } catch (e) {}
  }
  var openedMap = loadOpened();   // filename in Uploads/ -> { path, sha }

  function hex(buf) {
    return Array.prototype.map.call(new Uint8Array(buf), function (b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
  }
  function sha256(bytes) { return crypto.subtle.digest('SHA-256', bytes).then(hex); }

  function notice(text, kind) {
    if (Module.b3dNotice) { Module.b3dNotice(text, kind || 'info'); return; }
    console.log('b3d shared: ' + text);
  }

  function apiList(rel) {
    return Module.b3dHome.ask('shared/list', { path: rel || '' }).then(function (r) {
      return r.json().then(function (a) {
        if (!r.ok || !a || !a.ok) {
          var err = new Error((a && a.error) || ('Shared folder answered ' + r.status + '.'));
          err.status = r.status;
          throw err;
        }
        if (a.label) label = a.label;
        return a;
      });
    });
  }

  function apiRead(rel) {
    return Module.b3dHome.ask('shared/read', { path: rel }).then(function (r) {
      if (!r.ok) {
        return r.json().catch(function () { return {}; }).then(function (a) {
          throw new Error((a && a.error) || ('Could not read ' + rel + ' (' + r.status + ').'));
        });
      }
      var mtime = Number(r.headers.get('x-shared-mtime')) || Date.now();
      return r.arrayBuffer().then(function (buf) { return { bytes: new Uint8Array(buf), mtime: mtime }; });
    });
  }

  function apiWrite(rel, bytes, overwrite) {
    var l = getLink();
    if (!l) return Promise.reject(new Error('Not linked to server.'));
    var headers = {
      'Content-Type': 'application/octet-stream',
      'x-slicer-key': l.key,
      'x-shared-path': encodeURIComponent(rel),
      'x-shared-overwrite': overwrite === false ? '0' : '1',
    };
    if (l.anon) { headers.apikey = l.anon; headers.Authorization = 'Bearer ' + l.anon; }
    return fetch(l.door.replace(/\/+$/, '') + '/shared/write', {
      method: 'POST', headers: headers, body: bytes, cache: 'no-store',
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (a) {
        if (!r.ok || !a || !a.ok) {
          var err = new Error((a && a.error) || ('Could not save file (' + r.status + ').'));
          err.status = r.status;
          err.code = a && a.code;
          throw err;
        }
        return a;
      });
    });
  }

  function apiMkdir(rel) {
    return Module.b3dHome.ask('shared/mkdir', { path: rel }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (a) {
        if (!r.ok || !a || !a.ok) throw new Error((a && a.error) || ('Could not create folder (' + r.status + ').'));
        return a;
      });
    });
  }

  function probe() {
    if (!linked()) { enabled = false; return Promise.resolve(false); }
    if (probePromise) return probePromise;
    probePromise = apiList('').then(function () {
      enabled = true;
      console.log('b3d shared: "' + label + '" active');
      return true;
    }).catch(function (err) {
      enabled = false;
      if (err && err.status !== 404) console.warn('b3d shared: unavailable: ' + err.message);
      return false;
    });
    return probePromise;
  }

  function formatBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }
  function formatTime(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); }
    catch (e) { return ''; }
  }
  function extOf(name) {
    var low = String(name || '').toLowerCase();
    if (low.endsWith('.gcode.3mf')) return 'GCODE.3MF';
    var i = low.lastIndexOf('.');
    return i > 0 ? low.slice(i + 1).toUpperCase().slice(0, 8) : 'FILE';
  }
  function mimeOf(name) {
    var low = String(name || '').toLowerCase();
    if (low.endsWith('.3mf')) return 'model/3mf';
    if (low.endsWith('.stl')) return 'model/stl';
    if (low.endsWith('.obj')) return 'model/obj';
    if (low.endsWith('.svg')) return 'image/svg+xml';
    return 'application/octet-stream';
  }
  function parseAccept(accept) {
    var list = String(accept || '').toLowerCase().split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    if (!list.length || list.indexOf('*') >= 0 || list.indexOf('*.*') >= 0) return [];
    return list.filter(function (x) { return x.charAt(0) === '.'; });
  }
  function matchesAccept(name, exts) {
    if (!exts.length) return true;
    var low = String(name || '').toLowerCase();
    return exts.some(function (ext) { return low.endsWith(ext); });
  }
  function sanitizeName(name) {
    return String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '').trim();
  }

  function el(tag, attrs, kids) {
    var e = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'style') e.style.cssText = attrs[k];
      else if (k === 'class') e.className = attrs[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] != null) e.setAttribute(k, attrs[k] === true ? '' : String(attrs[k]));
    }
    (kids || []).forEach(function (c) { if (c != null && c !== false) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }

  var CSS = '.b3dsf{position:fixed;inset:0;z-index:2147483002;background:rgba(0,0,0,.42);display:flex;align-items:center;justify-content:center;'
    + 'font:13px/1.35 "Segoe UI",system-ui,-apple-system,sans-serif;color:#262e30}'
    + '.b3dsf-box{width:min(860px,94vw);height:min(580px,88vh);background:#fff;border-radius:8px;box-shadow:0 14px 44px rgba(0,0,0,.32);display:flex;flex-direction:column;overflow:hidden}'
    + '.b3dsf-box.save{width:min(680px,94vw);height:min(520px,88vh)}'
    + '.b3dsf-head{display:flex;align-items:center;gap:8px;padding:11px 15px;border-bottom:1px solid #e3e5e6;font-size:14px;font-weight:600}'
    + '.b3dsf-head span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
    + '.b3dsf-x{border:0;background:none;font-size:20px;line-height:1;cursor:pointer;color:#6b7375;padding:2px 6px;border-radius:4px}'
    + '.b3dsf-x:hover{background:#f0f1f1;color:#262e30}'
    + '.b3dsf-body{flex:1;display:flex;min-height:0}'
    + '.b3dsf-side{width:180px;border-right:1px solid #e3e5e6;padding:8px 0;overflow:auto;background:#f7f8f8;flex:none}'
    + '.b3dsf-place{display:flex;align-items:center;gap:8px;padding:8px 14px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
    + '.b3dsf-place:hover{background:#eceeee}.b3dsf-place.on{background:#e3f4e9;font-weight:600}'
    + '.b3dsf-sep{height:1px;background:#e3e5e6;margin:8px 0}'
    + '.b3dsf-main{flex:1;display:flex;flex-direction:column;min-width:0}'
    + '.b3dsf-bar{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid #f0f1f1;flex-wrap:wrap}'
    + '.b3dsf-path{flex:1;min-width:120px;color:#525a5c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
    + '.b3dsf-path a{color:inherit;cursor:pointer;text-decoration:none;font-weight:500}.b3dsf-path a:hover{text-decoration:underline}'
    + '.b3dsf-search{width:170px;border:1px solid #c9cfd1;border-radius:4px;padding:4px 8px;font:inherit;outline:none}'
    + '.b3dsf-search:focus{border-color:var(--b3dsf-accent)}'
    + '.b3dsf-toggle{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:#525a5c;cursor:pointer;user-select:none}'
    + '.b3dsf-mini{border:1px solid #c9cfd1;background:#fff;border-radius:4px;padding:4px 8px;cursor:pointer;font-size:12px;color:#262e30}'
    + '.b3dsf-mini:hover{background:#f4f5f5}'
    + '.b3dsf-list{flex:1;overflow:auto;padding:4px 0}'
    + '.b3dsf-row{display:flex;align-items:center;gap:10px;padding:7px 14px;cursor:pointer;user-select:none;border-bottom:1px solid #f5f6f6}'
    + '.b3dsf-row:hover{background:#f4f7f5}.b3dsf-row.on{background:#e3f4e9}'
    + '.b3dsf-badge{width:54px;text-align:center;font-size:10px;font-weight:700;padding:2px 4px;border-radius:3px;background:#eef0f0;color:#4a5355;flex:none;letter-spacing:.02em}'
    + '.b3dsf-badge.dir{background:#fef3d6;color:#996a00}'
    + '.b3dsf-badge.m3f{background:#dff3e6;color:#0b6e32}'
    + '.b3dsf-badge.stl{background:#e3effb;color:#1d5fa7}'
    + '.b3dsf-badge.gcode{background:#f3e5f5;color:#6a1b9a}'
    + '.b3dsf-fname{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}'
    + '.b3dsf-meta{font-size:11px;color:#7a8385;white-space:nowrap;flex:none}'
    + '.b3dsf-note{color:#6b7375;padding:34px 14px;text-align:center}'
    + '.b3dsf-namebar{display:flex;align-items:center;gap:8px;padding:10px 14px;border-top:1px solid #e3e5e6;background:#fafafa}'
    + '.b3dsf-namebar label{font-weight:600;white-space:nowrap}'
    + '.b3dsf-namein{flex:1;min-width:0;border:1px solid #c9cfd1;border-radius:4px;padding:6px 9px;font:inherit;outline:none}'
    + '.b3dsf-namein:focus{border-color:var(--b3dsf-accent)}'
    + '.b3dsf-warn{font-size:12px;color:#b26a00;padding:0 14px 6px;background:#fafafa}'
    + '.b3dsf-foot{display:flex;align-items:center;gap:8px;padding:10px 14px;border-top:1px solid #e3e5e6;flex-wrap:wrap}'
    + '.b3dsf-foot .say{flex:1;min-width:120px;color:#6b7375;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
    + '.b3dsf-btn{border:1px solid #c9cfd1;background:#fff;border-radius:4px;padding:6px 14px;cursor:pointer;font:inherit;color:#262e30}'
    + '.b3dsf-btn:hover:not(:disabled){background:#f4f5f5}'
    + '.b3dsf-btn.go{background:var(--b3dsf-accent);border-color:var(--b3dsf-accent);color:#fff;font-weight:600}'
    + '.b3dsf-btn.go:hover:not(:disabled){filter:brightness(.94)}'
    + '.b3dsf-btn:disabled{opacity:.5;cursor:default}'
    + '@media (max-width:600px){.b3dsf-side{width:130px}.b3dsf-meta.when{display:none}}';

  var FOLDER_SVG = '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M1.5 3.5h5l1.5 1.5h6.5v8h-13z" fill="#e8b84a" stroke="#c49a35"/></svg>';
  var DISK_SVG = '<svg width="16" height="16" viewBox="0 0 16 16"><rect x="1.5" y="3.5" width="13" height="9" rx="1.5" fill="#dfe3e4" stroke="#8a9294"/><circle cx="12" cy="10" r="1" fill="#3a4244"/></svg>';
  function icon(svg) { var s = el('span', { style: 'display:inline-flex;flex:none' }); s.innerHTML = svg; return s; }
  function ensureCss() { if (!document.getElementById('b3dsf-css')) document.head.appendChild(el('style', { id: 'b3dsf-css' }, [CSS])); }

  function badgeClass(entry) {
    if (entry.isDir) return 'b3dsf-badge dir';
    var e = extOf(entry.name);
    if (e === '3MF') return 'b3dsf-badge m3f';
    if (e === 'STL' || e === 'STEP' || e === 'STP' || e === 'OBJ' || e === 'AMF') return 'b3dsf-badge stl';
    if (e === 'GCODE' || e === 'GCODE.3MF') return 'b3dsf-badge gcode';
    return 'b3dsf-badge';
  }

  function blockUnderneath(root, onKey) {
    ['keydown', 'keyup', 'keypress', 'wheel', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'contextmenu'].forEach(function (t) {
      root.addEventListener(t, function (e) {
        e.stopPropagation();
        if (t === 'keydown' && onKey) onKey(e);
      });
    });
  }

  function triggerBrowserDownload(name, bytes) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
    console.log('wx download ' + name + ' ' + bytes.length + ' bytes');
  }

  // ── Input: Open / Import modal ───────────────────────────────────
  function openPicker(input) {
    ensureCss();
    var exts = parseAccept(input.accept);
    var multiple = !!input.multiple;
    var showAll = false;
    var curDir = getLastDir();
    var entries = [];
    var selected = [];   // array of entry objects (files only)
    var query = '';
    var busy = false, done = false;

    var root = el('div', { class: 'b3dsf', style: '--b3dsf-accent:' + ACCENT, role: 'dialog', 'aria-label': 'Open' });
    var side = el('div', { class: 'b3dsf-side' });
    var pathEl = el('div', { class: 'b3dsf-path' });
    var searchIn = el('input', { type: 'search', class: 'b3dsf-search', placeholder: 'Filter…', 'aria-label': 'Filter files' });
    var refreshBtn = el('button', { type: 'button', class: 'b3dsf-mini', title: 'Refresh', onclick: function () { loadDir(curDir); } }, ['Refresh']);
    var listEl = el('div', { class: 'b3dsf-list' });
    var say = el('span', { class: 'say' }, ['']);
    var openBtn = el('button', { type: 'button', class: 'b3dsf-btn go', disabled: true, onclick: function () { takeSelected(); } }, ['Open']);

    var barKids = [pathEl, searchIn];
    if (exts.length) {
      var cb = el('input', { type: 'checkbox', onchange: function () { showAll = cb.checked; renderList(); } });
      barKids.push(el('label', { class: 'b3dsf-toggle', title: 'Filter: ' + exts.join(', ') }, [cb, 'All files']));
    }
    barKids.push(refreshBtn);

    side.appendChild(el('div', { class: 'b3dsf-place on', onclick: function () { loadDir(''); } }, [icon(FOLDER_SVG), label]));
    side.appendChild(el('div', { class: 'b3dsf-sep' }));
    side.appendChild(el('div', { class: 'b3dsf-place', onclick: computer }, [icon(DISK_SVG), 'This computer…']));

    root.appendChild(el('div', { class: 'b3dsf-box' }, [
      el('div', { class: 'b3dsf-head' }, [
        el('span', {}, ['Open — ' + label]),
        el('button', { type: 'button', class: 'b3dsf-x', title: 'Close', onclick: function () { finish(null); } }, ['×']),
      ]),
      el('div', { class: 'b3dsf-body' }, [
        side,
        el('div', { class: 'b3dsf-main' }, [el('div', { class: 'b3dsf-bar' }, barKids), listEl]),
      ]),
      el('div', { class: 'b3dsf-foot' }, [
        say,
        el('button', { type: 'button', class: 'b3dsf-btn', onclick: function () { finish(null); } }, ['Cancel']),
        openBtn,
      ]),
    ]));

    searchIn.addEventListener('input', function () { query = searchIn.value.trim().toLowerCase(); renderList(); });
    blockUnderneath(root, function (e) {
      if (e.key === 'Escape') { e.preventDefault(); finish(null); }
      else if (e.key === 'Enter' && selected.length && document.activeElement !== searchIn) { e.preventDefault(); takeSelected(); }
      else if (e.key === 'Backspace' && document.activeElement !== searchIn && curDir) {
        e.preventDefault();
        var parts = curDir.split('/'); parts.pop(); loadDir(parts.join('/'));
      }
    });
    root.addEventListener('mousedown', function (e) { if (e.target === root) finish(null); });
    document.body.appendChild(root);
    root.tabIndex = -1;
    root.focus();

    function finish(files) {
      if (done) return; done = true;
      root.remove();
      if (files && files.length) {
        var dt = new DataTransfer();
        files.forEach(function (f) { dt.items.add(f); });
        input.files = dt.files;
        input.dispatchEvent(new Event('change'));
      } else {
        input.dispatchEvent(new Event('cancel'));
      }
    }

    function computer() {
      if (done) return; done = true;
      root.remove();
      bypass = true;
      input.addEventListener('change', function () {
        Array.prototype.forEach.call(input.files || [], function (f) {
          if (openedMap[f.name]) { delete openedMap[f.name]; saveOpened(openedMap); }
          if (Module.b3dProjects && Module.b3dProjects.untrack) Module.b3dProjects.untrack(UPLOADS + '/' + f.name);
        });
      }, { once: true });
      try { nativeClick.call(input); } finally { bypass = false; }
    }

    function fallbackUpstream() {
      if (done) return; done = true;
      root.remove();
      bypass = true;
      try { prevClick.call(input); } finally { bypass = false; }
    }

    function renderPath() {
      pathEl.textContent = '';
      pathEl.appendChild(el('a', { onclick: function () { loadDir(''); } }, [label]));
      if (!curDir) return;
      var acc = '';
      curDir.split('/').forEach(function (seg) {
        acc = acc ? acc + '/' + seg : seg;
        var target = acc;
        pathEl.appendChild(document.createTextNode(' › '));
        pathEl.appendChild(el('a', { onclick: function () { loadDir(target); } }, [seg]));
      });
    }

    function updateFoot() {
      openBtn.disabled = busy || !selected.length;
      if (!selected.length) say.textContent = '';
      else if (selected.length === 1) say.textContent = selected[0].name + ' (' + formatBytes(selected[0].size) + ')';
      else say.textContent = selected.length + ' files selected';
    }

    function renderList() {
      listEl.textContent = '';
      var visible = entries.filter(function (ent) {
        if (query && ent.name.toLowerCase().indexOf(query) < 0) return false;
        if (!ent.isDir && !showAll && !matchesAccept(ent.name, exts)) return false;
        return true;
      });
      if (curDir && !query) {
        var up = curDir.split('/').slice(0, -1).join('/');
        listEl.appendChild(el('div', { class: 'b3dsf-row', onclick: function () { loadDir(up); } }, [
          el('span', { class: 'b3dsf-badge dir' }, ['UP']),
          el('span', { class: 'b3dsf-fname' }, ['..']),
        ]));
      }
      visible.forEach(function (ent) {
        var isSel = selected.some(function (s) { return s.path === ent.path; });
        var row = el('div', {
          class: 'b3dsf-row' + (isSel ? ' on' : ''),
          title: ent.path,
          onclick: function (ev) {
            if (ent.isDir) { loadDir(ent.path); return; }
            if (multiple && (ev.ctrlKey || ev.metaKey)) {
              var idx = selected.findIndex(function (s) { return s.path === ent.path; });
              if (idx >= 0) selected.splice(idx, 1); else selected.push(ent);
            } else {
              selected = [ent];
            }
            renderList();
            updateFoot();
          },
          ondblclick: function () {
            if (ent.isDir) return;
            selected = [ent];
            takeSelected();
          },
        }, [
          el('span', { class: badgeClass(ent) }, [ent.isDir ? 'DIR' : extOf(ent.name)]),
          el('span', { class: 'b3dsf-fname' }, [ent.name]),
          el('span', { class: 'b3dsf-meta' }, [ent.isDir ? '' : formatBytes(ent.size)]),
          el('span', { class: 'b3dsf-meta when' }, [formatTime(ent.mtime)]),
        ]);
        listEl.appendChild(row);
      });
      if (!visible.length) {
        listEl.appendChild(el('div', { class: 'b3dsf-note' }, [
          query ? 'No files match "' + query + '".' : (exts.length && !showAll ? 'No matching files here (try "All files").' : 'Folder is empty.'),
        ]));
      }
    }

    function loadDir(rel) {
      curDir = rel || '';
      selected = [];
      entries = [];
      renderPath();
      updateFoot();
      listEl.textContent = '';
      listEl.appendChild(el('div', { class: 'b3dsf-note' }, ['Loading…']));
      apiList(curDir).then(function (a) {
        if (done) return;
        enabled = true;
        setLastDir(curDir);
        entries = a.entries || [];
        renderPath();
        renderList();
      }).catch(function (err) {
        if (done) return;
        if (err && err.status === 404 && !curDir) {
          enabled = false;
          fallbackUpstream();
          return;
        }
        if (err && err.status === 404 && curDir) { loadDir(''); return; }
        listEl.textContent = '';
        listEl.appendChild(el('div', { class: 'b3dsf-note' }, [err.message || 'Could not list folder.']));
      });
    }

    function takeSelected() {
      if (busy || !selected.length) return;
      busy = true;
      openBtn.disabled = true;
      say.textContent = 'Opening ' + (selected.length === 1 ? selected[0].name : selected.length + ' files') + '…';
      var picks = selected.slice();
      Promise.all(picks.map(function (ent) {
        return apiRead(ent.path).then(function (got) {
          return sha256(got.bytes).then(function (h) {
            openedMap[ent.name] = { path: ent.path, sha: h };
            return new File([got.bytes], ent.name, { type: mimeOf(ent.name), lastModified: got.mtime || Date.now() });
          });
        });
      })).then(function (files) {
        saveOpened(openedMap);
        setLastDir(curDir);
        finish(files);
      }).catch(function (err) {
        busy = false;
        updateFoot();
        say.textContent = err.message || 'Could not open file.';
      });
    }

    loadDir(curDir);
  }

  // ── Output: Save modal (for /home/web_user/Downloads/ writes) ────
  var saveQueue = [];
  var saveModalOpen = false;

  function enqueueSave(name, bytes) {
    saveQueue.push({ name: name, bytes: bytes });
    if (!saveModalOpen) drainSaveQueue();
  }

  function drainSaveQueue() {
    if (saveModalOpen || !saveQueue.length) return;
    var item = saveQueue.shift();
    saveModalOpen = true;
    showSaveModal(item.name, item.bytes, function () {
      saveModalOpen = false;
      drainSaveQueue();
    });
  }

  function showSaveModal(defaultName, bytes, onClose) {
    ensureCss();
    var curDir = getLastDir();
    var entries = [];
    var busy = false, done = false;

    var root = el('div', { class: 'b3dsf', style: '--b3dsf-accent:' + ACCENT, role: 'dialog', 'aria-label': 'Save file' });
    var pathEl = el('div', { class: 'b3dsf-path' });
    var newDirBtn = el('button', { type: 'button', class: 'b3dsf-mini', onclick: createFolder }, ['+ New folder']);
    var listEl = el('div', { class: 'b3dsf-list' });
    var nameIn = el('input', { type: 'text', class: 'b3dsf-namein', value: defaultName, 'aria-label': 'File name' });
    var warnEl = el('div', { class: 'b3dsf-warn', style: 'display:none' }, ['']);
    var say = el('span', { class: 'say' }, [formatBytes(bytes.length)]);
    var dlBtn = el('button', { type: 'button', class: 'b3dsf-btn', onclick: function () { triggerBrowserDownload(cleanInputName(), bytes); close(); } }, ['Download']);
    var bothBtn = el('button', { type: 'button', class: 'b3dsf-btn', onclick: function () { doSave(true); } }, ['Save & Download']);
    var saveBtn = el('button', { type: 'button', class: 'b3dsf-btn go', onclick: function () { doSave(false); } }, ['Save to ' + label]);

    root.appendChild(el('div', { class: 'b3dsf-box save' }, [
      el('div', { class: 'b3dsf-head' }, [
        el('span', {}, ['Save — ' + label]),
        el('button', { type: 'button', class: 'b3dsf-x', title: 'Close', onclick: close }, ['×']),
      ]),
      el('div', { class: 'b3dsf-bar' }, [pathEl, newDirBtn]),
      listEl,
      el('div', { class: 'b3dsf-namebar' }, [el('label', {}, ['Name:']), nameIn]),
      warnEl,
      el('div', { class: 'b3dsf-foot' }, [
        say,
        el('button', { type: 'button', class: 'b3dsf-btn', onclick: close }, ['Cancel']),
        dlBtn,
        bothBtn,
        saveBtn,
      ]),
    ]));

    blockUnderneath(root, function (e) {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Enter' && !busy) { e.preventDefault(); doSave(false); }
    });
    root.addEventListener('mousedown', function (e) { if (e.target === root) close(); });
    nameIn.addEventListener('input', updateWarn);
    document.body.appendChild(root);

    // Select filename stem (keeping extension like .3mf or .gcode.3mf)
    setTimeout(function () {
      try {
        nameIn.focus();
        var v = nameIn.value, dot = v.toLowerCase().endsWith('.gcode.3mf') ? v.length - 10 : v.lastIndexOf('.');
        nameIn.setSelectionRange(0, dot > 0 ? dot : v.length);
      } catch (e) {}
    }, 0);

    function cleanInputName() {
      return sanitizeName(nameIn.value) || sanitizeName(defaultName) || 'untitled';
    }

    function updateWarn() {
      var n = cleanInputName();
      var clash = entries.some(function (e) { return !e.isDir && e.name === n; });
      if (clash) {
        warnEl.textContent = 'Will overwrite existing "' + n + '" in this folder.';
        warnEl.style.display = '';
      } else {
        warnEl.style.display = 'none';
      }
      saveBtn.disabled = busy || !sanitizeName(nameIn.value);
      bothBtn.disabled = saveBtn.disabled;
    }

    function close() {
      if (done) return; done = true;
      root.remove();
      onClose();
    }

    function renderPath() {
      pathEl.textContent = '';
      pathEl.appendChild(el('a', { onclick: function () { loadDir(''); } }, [label]));
      if (!curDir) return;
      var acc = '';
      curDir.split('/').forEach(function (seg) {
        acc = acc ? acc + '/' + seg : seg;
        var target = acc;
        pathEl.appendChild(document.createTextNode(' › '));
        pathEl.appendChild(el('a', { onclick: function () { loadDir(target); } }, [seg]));
      });
    }

    function renderList() {
      listEl.textContent = '';
      if (curDir) {
        var up = curDir.split('/').slice(0, -1).join('/');
        listEl.appendChild(el('div', { class: 'b3dsf-row', onclick: function () { loadDir(up); } }, [
          el('span', { class: 'b3dsf-badge dir' }, ['UP']),
          el('span', { class: 'b3dsf-fname' }, ['..']),
        ]));
      }
      entries.forEach(function (ent) {
        listEl.appendChild(el('div', {
          class: 'b3dsf-row',
          title: ent.path,
          onclick: function () {
            if (ent.isDir) { loadDir(ent.path); return; }
            nameIn.value = ent.name;
            updateWarn();
          },
        }, [
          el('span', { class: badgeClass(ent) }, [ent.isDir ? 'DIR' : extOf(ent.name)]),
          el('span', { class: 'b3dsf-fname' }, [ent.name]),
          el('span', { class: 'b3dsf-meta' }, [ent.isDir ? '' : formatBytes(ent.size)]),
          el('span', { class: 'b3dsf-meta when' }, [formatTime(ent.mtime)]),
        ]));
      });
      if (!entries.length) listEl.appendChild(el('div', { class: 'b3dsf-note' }, ['Folder is empty.']));
      updateWarn();
    }

    function loadDir(rel) {
      curDir = rel || '';
      entries = [];
      renderPath();
      listEl.textContent = '';
      listEl.appendChild(el('div', { class: 'b3dsf-note' }, ['Loading…']));
      apiList(curDir).then(function (a) {
        if (done) return;
        entries = a.entries || [];
        setLastDir(curDir);
        renderPath();
        renderList();
      }).catch(function (err) {
        if (done) return;
        if (err && err.status === 404 && curDir) { loadDir(''); return; }
        listEl.textContent = '';
        listEl.appendChild(el('div', { class: 'b3dsf-note' }, [err.message || 'Could not list folder.']));
      });
    }

    function createFolder() {
      var raw = window.prompt('New folder name:');
      if (!raw) return;
      var clean = sanitizeName(raw).replace(/^\.+/, '');
      if (!clean) return;
      var target = curDir ? curDir + '/' + clean : clean;
      apiMkdir(target).then(function () { loadDir(target); }).catch(function (err) {
        say.textContent = err.message || 'Could not create folder.';
      });
    }

    function doSave(alsoDownload) {
      if (busy) return;
      var fname = sanitizeName(nameIn.value);
      if (!fname || fname.charAt(0) === '.') { say.textContent = 'Enter a valid file name.'; return; }
      var rel = curDir ? curDir + '/' + fname : fname;
      busy = true;
      saveBtn.disabled = true; bothBtn.disabled = true; dlBtn.disabled = true;
      say.textContent = 'Saving ' + rel + '…';
      apiWrite(rel, bytes, true).then(function () {
        setLastDir(curDir);
        if (alsoDownload) triggerBrowserDownload(fname, bytes);
        notice('Saved ' + rel + ' to ' + label + '.', 'info');
        close();
      }).catch(function (err) {
        busy = false;
        dlBtn.disabled = false;
        updateWarn();
        say.textContent = err.message || 'Could not save file.';
      });
    }

    loadDir(curDir);
  }

  // ── Hook Open picker ─────────────────────────────────────────────
  HTMLInputElement.prototype.click = function () {
    if (this.type !== 'file' || bypass || !linked() || enabled === false) return prevClick.apply(this, arguments);
    openPicker(this);
  };

  // ── Hook Downloads + In-place Ctrl+S on Uploads ──────────────────
  var dlTimers = {};
  var upTimers = {};

  function onDownloadWritten(abs) {
    if (!abs || abs.indexOf(DOWNLOADS + '/') !== 0 || /\.tmp$/i.test(abs)) return;
    clearTimeout(dlTimers[abs]);
    dlTimers[abs] = setTimeout(function () {
      delete dlTimers[abs];
      var data;
      try { data = Module.FS.readFile(abs); } catch (e) { return; }
      var copy = data.slice();
      var name = abs.slice(DOWNLOADS.length + 1);
      var decide = enabled === null ? probe() : Promise.resolve(enabled);
      decide.then(function (ok) {
        if (ok) enqueueSave(name, copy);
        else triggerBrowserDownload(name, copy);
      });
    }, 500);
  }

  function onUploadWritten(abs) {
    if (!abs || abs.indexOf(UPLOADS + '/') !== 0 || /\.tmp$/i.test(abs)) return;
    var name = abs.slice(UPLOADS.length + 1);
    if (!openedMap[name]) return;
    clearTimeout(upTimers[abs]);
    upTimers[abs] = setTimeout(function () {
      delete upTimers[abs];
      var entry = openedMap[name];
      if (!entry || !linked()) return;
      var data;
      try { data = Module.FS.readFile(abs); } catch (e) { return; }
      var copy = data.slice();
      sha256(copy).then(function (h) {
        if (h === entry.sha) return;
        return apiWrite(entry.path, copy, true).then(function () {
          entry.sha = h;
          saveOpened(openedMap);
          notice('Saved ' + entry.path + ' to ' + label + '.', 'info');
        });
      }).catch(function (err) {
        notice('Could not save ' + entry.path + ' to ' + label + ': ' + (err && err.message || err), 'refused');
      });
    }, 800);
  }

  // Install Module.wxDownloads before bambustudio.js runs wxpage_fd_watch_downloads (which skips if already set).
  // Wrapping FS.writeFile ignores JS-side restores (home-folder-sync.js, wxpage_fd_pick) while catching all C++ saves/exports.
  Module.preRun = Module.preRun || [];
  Module.preRun.push(function () {
    probe();
    var FS = Module.FS;
    var jsWriting = 0;
    var origWriteFile = FS.writeFile;
    if (typeof origWriteFile === 'function') {
      FS.writeFile = function () {
        jsWriting++;
        try { return origWriteFile.apply(this, arguments); }
        finally { jsWriting--; }
      };
    }
    Module.wxDownloads = onDownloadWritten;
    var origClose = FS.close;
    FS.close = function (stream) {
      var p = stream && stream.path, wrote = stream && ((stream.flags & 3) !== 0);
      var r = origClose.apply(this, arguments);
      if (!jsWriting && wrote && typeof p === 'string') {
        onDownloadWritten(p);
        onUploadWritten(p);
      }
      return r;
    };
    var origRename = FS.rename;
    FS.rename = function (oldPath, newPath) {
      var r = origRename.apply(this, arguments);
      if (!jsWriting && typeof newPath === 'string') {
        onDownloadWritten(newPath);
        onUploadWritten(newPath);
      }
      return r;
    };
  });
})();
