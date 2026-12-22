// farm-helper/bambu-home/home-sync.mjs — optional self-hosted backend for package/home-folder-sync.js.
// Implements the slicer-home door protocol (POST /list, /get, /upload, /commit, /remove + signed GET/PUT /blob/<sha256>)
// so multiple browsers share one /home/web_user folder (settings, presets, printer config) with 3-way merge and
// AES-256-GCM sealing. Node built-ins only, zero packages. MIT licence (LICENSE).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_JSON_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const DEFAULT_SHARED_MAX_FILE_BYTES = 100 * 1024 * 1024;
const BLOB_TTL_SEC = 600;

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ""), "utf8");
  const bb = Buffer.from(String(b ?? ""), "utf8");
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function validRelPath(p) {
  if (typeof p !== "string" || !p || p.length > 512) return false;
  if (p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  return p.split("/").every((seg) => seg && seg !== "." && seg !== "..");
}

function validSharedRelPath(p, { allowEmpty = false } = {}) {
  if (typeof p !== "string" || p.length > 512) return false;
  if (!p) return allowEmpty;
  if (p.startsWith("/") || p.endsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  return p.split("/").every((seg) => seg && seg !== "." && seg !== ".." && !seg.startsWith("."));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const fail = (err) => { if (!done) { done = true; reject(err); } };
    req.on("data", (c) => {
      if (done) return;
      total += c.length;
      if (total > limit) { req.destroy(); return fail(Object.assign(new Error("Payload too large."), { status: 413 })); }
      chunks.push(c);
    });
    req.on("end", () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on("error", fail);
  });
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Create a self-hosted home-folder-sync handler.
 * @param {{dir: string, key: string, publicUrl: string, prefix?: string, owner?: string,
 *   maxFileBytes?: number, maxTotalBytes?: number, sharedDir?: string, sharedLabel?: string,
 *   sharedMaxFileBytes?: number, allowsOrigin?: (o: string) => boolean, say?: (s: string) => void}} opts
 */
export function createHomeSync(opts) {
  const dir = path.resolve(opts.dir);
  const key = String(opts.key || "");
  if (!dir || !key) throw new Error("homeSync requires dir and key");
  const prefix = (opts.prefix || "/home-sync").replace(/\/+$/, "");
  const publicUrl = String(opts.publicUrl || "").replace(/\/+$/, "");
  const owner = String(opts.owner || "self-hosted");
  const maxFileBytes = Number(opts.maxFileBytes) || DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = Number(opts.maxTotalBytes) || DEFAULT_MAX_TOTAL_BYTES;
  const sharedMaxFileBytes = Number(opts.sharedMaxFileBytes) || Math.max(maxFileBytes, DEFAULT_SHARED_MAX_FILE_BYTES);
  const sharedLabel = String(opts.sharedLabel || "Shared folder").trim() || "Shared folder";
  let sharedRoot = null;
  if (opts.sharedDir) {
    const resolved = path.resolve(opts.sharedDir);
    fs.mkdirSync(resolved, { recursive: true });
    sharedRoot = fs.realpathSync(resolved);
  }
  const allowsOrigin = typeof opts.allowsOrigin === "function" ? opts.allowsOrigin : () => true;
  const say = opts.say || console.log;

  function insideShared(p) {
    return !!sharedRoot && (p === sharedRoot || p.startsWith(sharedRoot + path.sep));
  }

  function resolveSharedExisting(rel) {
    if (!sharedRoot) return { error: "Shared folder not configured.", status: 404 };
    if (!validSharedRelPath(rel, { allowEmpty: true })) return { error: "Invalid shared path.", status: 400 };
    const candidate = rel ? path.resolve(sharedRoot, rel) : sharedRoot;
    if (!insideShared(candidate)) return { error: "Path escapes shared folder.", status: 400 };
    if (!fs.existsSync(candidate)) return { error: "Not found.", status: 404 };
    let real;
    try { real = fs.realpathSync(candidate); } catch { return { error: "Not found.", status: 404 }; }
    if (!insideShared(real)) return { error: "Path escapes shared folder.", status: 403 };
    return { full: real, rel };
  }

  function resolveSharedWritable(rel) {
    if (!sharedRoot) return { error: "Shared folder not configured.", status: 404 };
    if (!validSharedRelPath(rel, { allowEmpty: false })) return { error: "Invalid shared path.", status: 400 };
    const candidate = path.resolve(sharedRoot, rel);
    if (!insideShared(candidate) || candidate === sharedRoot) return { error: "Path escapes shared folder.", status: 400 };
    // Verify nearest existing ancestor does not symlink outside sharedRoot
    let cur = path.dirname(candidate);
    while (!fs.existsSync(cur) && cur !== sharedRoot && cur !== path.dirname(cur)) cur = path.dirname(cur);
    let realAnc;
    try { realAnc = fs.realpathSync(cur); } catch { return { error: "Parent directory invalid.", status: 400 }; }
    if (!insideShared(realAnc)) return { error: "Path escapes shared folder.", status: 403 };
    if (fs.existsSync(candidate)) {
      const lst = fs.lstatSync(candidate);
      if (lst.isSymbolicLink()) return { error: "Refusing to write through symbolic link.", status: 403 };
      if (lst.isDirectory()) return { error: "Target path is a directory.", status: 409 };
    }
    return { full: candidate, rel };
  }

  const blobsDir = path.join(dir, "blobs");
  const statePath = path.join(dir, "state.json");
  fs.mkdirSync(blobsDir, { recursive: true, mode: 0o700 });

  function loadState() {
    try {
      const s = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (s && typeof s === "object" && typeof s.seal === "string") {
        s.apps = s.apps && typeof s.apps === "object" ? s.apps : {};
        return s;
      }
    } catch { /* fresh state */ }
    const fresh = {
      owner,
      seal: crypto.randomBytes(32).toString("base64"),
      hmacSecret: crypto.randomBytes(32).toString("hex"),
      apps: {},
    };
    saveState(fresh);
    return fresh;
  }

  function saveState(s) {
    const tmp = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, statePath);
  }

  let state = loadState();
  if (!state.hmacSecret) {
    state.hmacSecret = crypto.randomBytes(32).toString("hex");
    saveState(state);
  }

  function appFiles(app) {
    const a = String(app || "default").replace(/[^a-z0-9_-]/gi, "") || "default";
    if (!state.apps[a]) state.apps[a] = {};
    return state.apps[a];
  }

  function signBlob(method, sha, exp) {
    return crypto.createHmac("sha256", state.hmacSecret).update(`${method}:${sha}:${exp}`).digest("hex");
  }

  function blobUrl(req, method, sha) {
    const exp = Math.floor(Date.now() / 1000) + BLOB_TTL_SEC;
    const sig = signBlob(method, sha, exp);
    const base = publicUrl || `http://${req.headers.host || "127.0.0.1"}${prefix}`;
    return `${base}/blob/${sha}?exp=${exp}&sig=${sig}`;
  }

  function verifyBlobSig(method, sha, u) {
    const exp = Number(u.searchParams.get("exp"));
    const sig = u.searchParams.get("sig") || "";
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
    return safeEqual(sig, signBlob(method, sha, exp));
  }

  function blobPath(sha) {
    return path.join(blobsDir, sha);
  }

  function totalBlobBytes() {
    let total = 0;
    for (const name of fs.readdirSync(blobsDir)) {
      if (!SHA_RE.test(name)) continue;
      try { total += fs.statSync(path.join(blobsDir, name)).size; } catch { /* raced */ }
    }
    return total;
  }

  function gcBlobs() {
    const used = new Set();
    for (const files of Object.values(state.apps)) {
      for (const f of Object.values(files)) if (f?.sha256) used.add(f.sha256);
    }
    const cutoff = Date.now() - BLOB_TTL_SEC * 1000;
    for (const name of fs.readdirSync(blobsDir)) {
      if (!SHA_RE.test(name) || used.has(name)) continue;
      const full = path.join(blobsDir, name);
      try { if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full); } catch { /* ignore */ }
    }
  }

  /** Seed a plain (unsealed) file directly into the store if not already present (or when force=true). */
  function seedFile(app, relPath, buf, { force = false } = {}) {
    if (!validRelPath(relPath)) throw new Error(`invalid seed path: ${relPath}`);
    const files = appFiles(app);
    if (!force && files[relPath]) return false;
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
    const sha = crypto.createHash("sha256").update(data).digest("hex");
    fs.writeFileSync(blobPath(sha), data, { mode: 0o600 });
    files[relPath] = { path: relPath, sha256: sha, bytes: data.length, mtime: Date.now() };
    saveState(state);
    return true;
  }

  async function handle(req, res) {
    const u = new URL(req.url || "/", "http://x");
    if (u.pathname !== prefix && !u.pathname.startsWith(prefix + "/")) return false;

    const origin = req.headers.origin;
    if (origin && !allowsOrigin(origin)) {
      json(res, 403, { ok: false, error: "Origin not allowed." });
      return true;
    }

    const sub = u.pathname.slice(prefix.length).replace(/^\/+/, "");

    // Signed blob GET / PUT: /home-sync/blob/<sha256>?exp=...&sig=...
    if (sub.startsWith("blob/")) {
      const sha = sub.slice("blob/".length);
      if (!SHA_RE.test(sha)) { json(res, 400, { ok: false, error: "Bad blob hash." }); return true; }
      if (req.method === "GET" || req.method === "HEAD") {
        if (!verifyBlobSig("GET", sha, u)) { json(res, 403, { ok: false, error: "Expired or invalid link." }); return true; }
        const full = blobPath(sha);
        if (!fs.existsSync(full)) { json(res, 404, { ok: false, error: "Blob not found." }); return true; }
        const st = fs.statSync(full);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", "Content-Length": st.size });
        if (req.method === "HEAD") { res.end(); return true; }
        fs.createReadStream(full).pipe(res);
        return true;
      }
      if (req.method === "PUT") {
        if (!verifyBlobSig("PUT", sha, u)) { json(res, 403, { ok: false, error: "Expired or invalid upload link." }); return true; }
        try {
          const data = await readBody(req, maxFileBytes);
          if (totalBlobBytes() + data.length > maxTotalBytes) {
            json(res, 507, { ok: false, error: "Home sync storage limit reached." });
            return true;
          }
          const full = blobPath(sha);
          const tmp = `${full}.${process.pid}.${Date.now()}.tmp`;
          fs.writeFileSync(tmp, data, { mode: 0o600 });
          fs.renameSync(tmp, full);
          res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
          res.end("ok");
        } catch (err) {
          json(res, err.status || 400, { ok: false, error: err.message });
        }
        return true;
      }
      json(res, 405, { ok: false, error: "Method not allowed." });
      return true;
    }

    if (req.method !== "POST") {
      json(res, 405, { ok: false, error: "Method not allowed." });
      return true;
    }

    if (!safeEqual(req.headers["x-slicer-key"], key)) {
      json(res, 401, { ok: false, code: "no_key", error: "Invalid sync key." });
      return true;
    }

    // Binary write to optional shared folder: POST /home-sync/shared/write (header x-shared-path)
    if (sub === "shared/write") {
      if (!sharedRoot) { json(res, 404, { ok: false, error: "Shared folder not configured." }); return true; }
      let rawRel = req.headers["x-shared-path"];
      if (typeof rawRel === "string") {
        try { rawRel = decodeURIComponent(rawRel); } catch { json(res, 400, { ok: false, error: "Invalid path encoding." }); return true; }
      } else {
        rawRel = u.searchParams.get("path") || "";
      }
      const target = resolveSharedWritable(rawRel);
      if (target.error) { json(res, target.status, { ok: false, error: target.error }); return true; }
      const overwrite = req.headers["x-shared-overwrite"] !== "0";
      if (!overwrite && fs.existsSync(target.full)) {
        json(res, 409, { ok: false, code: "exists", error: "File already exists." });
        return true;
      }
      let data;
      try {
        data = await readBody(req, sharedMaxFileBytes);
      } catch (err) {
        json(res, err.status || 400, { ok: false, error: err.message });
        return true;
      }
      const parent = path.dirname(target.full);
      fs.mkdirSync(parent, { recursive: true });
      const realParent = fs.realpathSync(parent);
      if (!insideShared(realParent)) { json(res, 403, { ok: false, error: "Path escapes shared folder." }); return true; }
      const finalPath = path.join(realParent, path.basename(target.full));
      const tmp = path.join(realParent, `.b3d-write-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
      try {
        fs.writeFileSync(tmp, data, { mode: 0o664 });
        try { fs.chmodSync(tmp, 0o664); } catch { /* ignore */ }
        fs.renameSync(tmp, finalPath);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        json(res, 500, { ok: false, error: `Could not save file: ${err.message}` });
        return true;
      }
      const st = fs.statSync(finalPath);
      json(res, 200, { ok: true, path: target.rel, bytes: st.size, mtime: Math.round(st.mtimeMs) });
      return true;
    }

    let body;
    try {
      const raw = await readBody(req, MAX_JSON_BYTES);
      body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
    } catch (err) {
      json(res, err.status || 400, { ok: false, error: "Invalid JSON body." });
      return true;
    }

    if (sub === "shared/list") {
      if (!sharedRoot) { json(res, 404, { ok: false, error: "Shared folder not configured." }); return true; }
      const rel = typeof body.path === "string" ? body.path.replace(/^\/+|\/+$/g, "") : "";
      const dirRes = resolveSharedExisting(rel);
      if (dirRes.error) { json(res, dirRes.status, { ok: false, error: dirRes.error }); return true; }
      let stDir;
      try { stDir = fs.statSync(dirRes.full); } catch { json(res, 404, { ok: false, error: "Not found." }); return true; }
      if (!stDir.isDirectory()) { json(res, 400, { ok: false, error: "Path is not a directory." }); return true; }
      const entries = [];
      for (const name of fs.readdirSync(dirRes.full)) {
        if (!name || name.startsWith(".")) continue;
        const full = path.join(dirRes.full, name);
        let real, st;
        try {
          real = fs.realpathSync(full);
          if (!insideShared(real)) continue;
          st = fs.statSync(real);
        } catch { continue; }
        if (!st.isDirectory() && !st.isFile()) continue;
        entries.push({
          name,
          path: rel ? `${rel}/${name}` : name,
          isDir: st.isDirectory(),
          size: st.isDirectory() ? 0 : st.size,
          mtime: Math.round(st.mtimeMs),
        });
      }
      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        if (a.isDir) return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        return (b.mtime - a.mtime) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      });
      json(res, 200, { ok: true, label: sharedLabel, path: rel, entries });
      return true;
    }

    if (sub === "shared/read") {
      if (!sharedRoot) { json(res, 404, { ok: false, error: "Shared folder not configured." }); return true; }
      const rel = typeof body.path === "string" ? body.path : "";
      if (!rel) { json(res, 400, { ok: false, error: "Missing path." }); return true; }
      const fileRes = resolveSharedExisting(rel);
      if (fileRes.error) { json(res, fileRes.status, { ok: false, error: fileRes.error }); return true; }
      let st;
      try { st = fs.statSync(fileRes.full); } catch { json(res, 404, { ok: false, error: "Not found." }); return true; }
      if (!st.isFile()) { json(res, 400, { ok: false, error: "Not a file." }); return true; }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "Content-Length": st.size,
        "X-Shared-Mtime": String(Math.round(st.mtimeMs)),
      });
      fs.createReadStream(fileRes.full).pipe(res);
      return true;
    }

    if (sub === "shared/mkdir") {
      if (!sharedRoot) { json(res, 404, { ok: false, error: "Shared folder not configured." }); return true; }
      const rel = typeof body.path === "string" ? body.path.replace(/^\/+|\/+$/g, "") : "";
      if (!validSharedRelPath(rel, { allowEmpty: false })) { json(res, 400, { ok: false, error: "Invalid folder path." }); return true; }
      const candidate = path.resolve(sharedRoot, rel);
      if (!insideShared(candidate) || candidate === sharedRoot) { json(res, 400, { ok: false, error: "Path escapes shared folder." }); return true; }
      let cur = candidate;
      while (!fs.existsSync(cur) && cur !== sharedRoot && cur !== path.dirname(cur)) cur = path.dirname(cur);
      let realAnc;
      try { realAnc = fs.realpathSync(cur); } catch { json(res, 400, { ok: false, error: "Parent directory invalid." }); return true; }
      if (!insideShared(realAnc)) { json(res, 403, { ok: false, error: "Path escapes shared folder." }); return true; }
      fs.mkdirSync(candidate, { recursive: true });
      const realMade = fs.realpathSync(candidate);
      if (!insideShared(realMade)) { json(res, 403, { ok: false, error: "Path escapes shared folder." }); return true; }
      json(res, 200, { ok: true, path: rel });
      return true;
    }

    const files = appFiles(body.app);

    if (sub === "list") {
      json(res, 200, {
        ok: true,
        owner: state.owner || owner,
        seal: state.seal,
        files: Object.values(files),
      });
      return true;
    }

    if (sub === "get") {
      const shas = Array.isArray(body.sha256s) ? body.sha256s : [];
      const urls = {};
      for (const s of shas) {
        if (SHA_RE.test(String(s)) && fs.existsSync(blobPath(s))) {
          urls[s] = blobUrl(req, "GET", s);
        }
      }
      json(res, 200, { ok: true, urls });
      return true;
    }

    if (sub === "upload") {
      const sha = String(body.sha256 || "");
      const bytes = Number(body.bytes) || 0;
      if (!SHA_RE.test(sha)) { json(res, 400, { ok: false, error: "Bad sha256." }); return true; }
      if (bytes > maxFileBytes) { json(res, 413, { ok: false, error: "File too large." }); return true; }
      if (fs.existsSync(blobPath(sha))) {
        json(res, 200, { ok: true, upload: null });
        return true;
      }
      json(res, 200, { ok: true, upload: blobUrl(req, "PUT", sha) });
      return true;
    }

    if (sub === "commit") {
      const rel = body.path;
      const sha = String(body.sha256 || "");
      const bytes = Number(body.bytes) || 0;
      const mtime = Number(body.mtime) || Date.now();
      const base = body.base || null;
      if (!validRelPath(rel) || !SHA_RE.test(sha)) { json(res, 400, { ok: false, error: "Bad path or sha256." }); return true; }
      if (!fs.existsSync(blobPath(sha))) { json(res, 400, { ok: false, error: "Blob not uploaded." }); return true; }
      const cur = files[rel] || null;
      if ((cur ? cur.sha256 : null) !== base) {
        json(res, 200, { ok: false, code: "changed", file: cur });
        return true;
      }
      files[rel] = { path: rel, sha256: sha, bytes, mtime };
      saveState(state);
      gcBlobs();
      json(res, 200, { ok: true });
      return true;
    }

    if (sub === "remove") {
      const rel = body.path;
      const base = body.base || null;
      if (!validRelPath(rel)) { json(res, 400, { ok: false, error: "Bad path." }); return true; }
      const cur = files[rel] || null;
      if ((cur ? cur.sha256 : null) !== base) {
        json(res, 200, { ok: false, code: "changed", file: cur });
        return true;
      }
      delete files[rel];
      saveState(state);
      gcBlobs();
      json(res, 200, { ok: true });
      return true;
    }

    // Benign stubs for optional Boolean3d project/library endpoints so linked tabs stay quiet
    if (sub === "projects") { json(res, 200, { ok: true, projects: [] }); return true; }
    if (sub === "disk") { json(res, 200, { ok: true, used: totalBlobBytes(), limit: maxTotalBytes, folders: [], parts: [] }); return true; }

    say(`home-sync: unknown op "${sub}"`);
    json(res, 404, { ok: false, error: "Unknown op." });
    return true;
  }

  say(`home-sync active at ${prefix} (${Object.values(state.apps).reduce((n, a) => n + Object.keys(a).length, 0)} file(s))${sharedRoot ? `, shared folder "${sharedLabel}" enabled` : ""}`);
  return { handle, seedFile, state: () => state };
}
