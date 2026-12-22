import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { startHelper } from "../bambu-home/helper.mjs";
import { configureAllowlist, isAllowedHost, assertAllowedHost } from "../bambu-home/allowlist.mjs";
import { originAllowed } from "../bambu-home/pairing.mjs";
import { chamberCamera, chamberCameraStream } from "../bambu.mjs";

function rawUpgrade(port, reqPath, origin) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path: reqPath, method: "GET",
      headers: {
        Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        ...(origin ? { Origin: origin } : {}),
      },
    });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (d) => body += d);
      res.on("end", () => resolve({ upgraded: false, status: res.statusCode, body: body.trim() }));
    });
    req.on("upgrade", (res, sock) => {
      sock.destroy();
      resolve({ upgraded: true, status: 101 });
    });
    req.on("error", reject);
    req.end();
  });
}

test("allowlist is disabled by default and enforces exact targets when configured", () => {
  configureAllowlist(null, () => {});
  assert.equal(isAllowedHost("198.51.100.10"), true);

  configureAllowlist(["198.51.100.10"], () => {});
  assert.equal(isAllowedHost("198.51.100.10"), true);
  assert.equal(isAllowedHost("::ffff:198.51.100.10"), true);
  assert.equal(isAllowedHost("198.51.100.11"), false);
  assert.throws(() => assertAllowedHost("198.51.100.11"), { code: "NOT_ALLOWED" });

  configureAllowlist([], () => {});
  assert.equal(isAllowedHost("198.51.100.10"), false);

  configureAllowlist(null, () => {});
});

test("originsOnly rejects default third-party origins while keeping configured ones", () => {
  assert.equal(originAllowed("https://slicers.boolean3d.com", ["https://slicer.example.com"], { originsOnly: false }), true);
  assert.equal(originAllowed("https://slicers.boolean3d.com", ["https://slicer.example.com"], { originsOnly: true }), false);
  assert.equal(originAllowed("https://slicer.example.com", ["https://slicer.example.com"], { originsOnly: true }), true);
  assert.equal(originAllowed("https://evil.example", ["https://slicer.example.com"], { originsOnly: true }), false);
});

test("hardened startHelper blocks ?to= tunnel, foreign/default origins, proxied /state.json, and non-allowed detect", async () => {
  const h = startHelper({
    tabHost: "127.0.0.1",
    tabPort: 0,
    origins: ["https://slicer.example.com"],
    originsOnly: true,
    allow: ["198.51.100.10"],
    search: false,
    tunnel: false,
    cloud: false,
  }, { discover: true, loop: false, say: () => {} });

  try {
    const port = await h.tabPort;
    assert.ok(port > 0);

    // Origins
    assert.equal((await rawUpgrade(port, "/", "https://evil.example")).status, 403);
    assert.equal((await rawUpgrade(port, "/", "https://slicers.boolean3d.com")).status, 403);
    assert.equal((await rawUpgrade(port, "/", "https://slicer.example.com")).upgraded, true);

    // Tunnel disabled
    assert.equal((await rawUpgrade(port, "/?to=127.0.0.1:80", "https://slicer.example.com")).status, 403);

    // Direct local /state.json works, proxied X-Forwarded-For hides it
    const local = await (await fetch(`http://127.0.0.1:${port}/state.json`)).json();
    assert.ok(local.code);
    const proxied = await (await fetch(`http://127.0.0.1:${port}/state.json`, {
      headers: { "X-Forwarded-For": "203.0.113.5" },
    })).text();
    assert.equal(proxied.includes(local.code), false);

    // Pair over WS and check allow-list refusal on detect + pool.take
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const inbox = [];
    let waiter = null;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (waiter) { const fn = waiter; waiter = null; fn(m); } else inbox.push(m);
    };
    const next = () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise((r) => waiter = r);

    ws.send(JSON.stringify({ op: "pair", code: local.code, name: "unit-test" }));
    assert.equal((await next()).ok, true);

    ws.send(JSON.stringify({ op: "detect", id: 1, ip: "198.51.100.99" }));
    const res = await next();
    assert.equal(res.ok, false);
    assert.match(res.error, /allow-list/i);

    ws.send(JSON.stringify({ op: "search", id: 2, ip: "198.51.100.99" }));
    const sRes = await next();
    assert.equal(sRes.ok, false);
    assert.match(sRes.error, /allow-list/i);

    ws.close();
    await assert.rejects(() => h.pool.take("TESTSERIAL", "198.51.100.99", "12345678"), { code: "NOT_ALLOWED" });
  } finally {
    h.stop();
    configureAllowlist(null, () => {});
  }
});

test("self-hosted homeSync handles list, upload, commit, get, conflict, remove, and auth checks", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b3d-homesync-test-"));
  const syncKey = "test-sync-key-123456";
  const h = startHelper({
    tabHost: "127.0.0.1",
    tabPort: 0,
    origins: ["https://slicer.example.com"],
    originsOnly: true,
    allow: ["198.51.100.10"],
    search: false,
    tunnel: false,
    cloud: false,
    homeSync: { dir, key: syncKey },
  }, { discover: false, loop: false, say: () => {} });

  try {
    const port = await h.tabPort;
    const base = `http://127.0.0.1:${port}/home-sync`;
    const post = (op, body, headers = {}) => fetch(`${base}/${op}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-slicer-key": syncKey, Origin: "https://slicer.example.com", ...headers },
      body: JSON.stringify({ app: "bambu", ...body }),
    });

    // Rejects wrong key and bad origin
    assert.equal((await post("list", {}, { "x-slicer-key": "wrong" })).status, 401);
    assert.equal((await post("list", {}, { Origin: "https://evil.example" })).status, 403);

    // Initial list returns seal key and empty files
    const list1 = await (await post("list", {})).json();
    assert.equal(list1.ok, true);
    assert.equal(Buffer.from(list1.seal, "base64").length, 32);
    assert.deepEqual(list1.files, []);

    // Upload + commit a file
    const payload = Buffer.from('{"app":{"language":"en_US"}}\n');
    const sha = crypto.createHash("sha256").update(payload).digest("hex");
    const up = await (await post("upload", { sha256: sha, bytes: payload.length })).json();
    assert.equal(up.ok, true);
    assert.ok(up.upload);

    const putRes = await fetch(up.upload, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: payload });
    assert.equal(putRes.status, 200);

    const commit1 = await (await post("commit", { path: ".BambuStudio/BambuStudio.conf", sha256: sha, bytes: payload.length, mtime: 1000, base: null })).json();
    assert.equal(commit1.ok, true);

    // Conflicting commit with stale base returns code=changed
    const conflict = await (await post("commit", { path: ".BambuStudio/BambuStudio.conf", sha256: sha, bytes: payload.length, mtime: 2000, base: null })).json();
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "changed");
    assert.equal(conflict.file.sha256, sha);

    // Get signed URL and fetch bytes back
    const got = await (await post("get", { sha256s: [sha] })).json();
    assert.equal(got.ok, true);
    const bytes = Buffer.from(await (await fetch(got.urls[sha])).arrayBuffer());
    assert.deepEqual(bytes, payload);

    // Path traversal rejected
    assert.equal((await post("commit", { path: "../escape", sha256: sha, bytes: payload.length, mtime: 1000, base: null })).status, 400);

    // Remove file
    const rem = await (await post("remove", { path: ".BambuStudio/BambuStudio.conf", base: sha })).json();
    assert.equal(rem.ok, true);
    const list2 = await (await post("list", {})).json();
    assert.deepEqual(list2.files, []);

    // Shared folder disabled when sharedDir not configured
    assert.equal((await post("shared/list", {})).status, 404);
  } finally {
    h.stop();
    configureAllowlist(null, () => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("self-hosted homeSync sharedDir supports list, read, write, mkdir and blocks traversal/symlinks", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "b3d-homesync-shared-"));
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), "b3d-shared-dir-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "b3d-outside-dir-"));
  const syncKey = "test-shared-key-7890";

  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret");
  fs.writeFileSync(path.join(sharedDir, "part.stl"), Buffer.from("solid box\nendsolid box\n"));
  fs.writeFileSync(path.join(sharedDir, ".hidden"), "ignore-me");
  fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(sharedDir, "escape.txt"));
  fs.symlinkSync(outsideDir, path.join(sharedDir, "escape-dir"));

  const h = startHelper({
    tabHost: "127.0.0.1",
    tabPort: 0,
    origins: ["https://slicer.example.com"],
    originsOnly: true,
    allow: ["198.51.100.10"],
    search: false,
    tunnel: false,
    cloud: false,
    homeSync: { dir: homeDir, key: syncKey, sharedDir, sharedLabel: "Test prints" },
  }, { discover: false, loop: false, say: () => {} });

  try {
    const port = await h.tabPort;
    const base = `http://127.0.0.1:${port}/home-sync`;
    const post = (op, body, headers = {}) => fetch(`${base}/${op}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-slicer-key": syncKey, Origin: "https://slicer.example.com", ...headers },
      body: JSON.stringify(body),
    });

    // Auth + Origin enforced
    assert.equal((await post("shared/list", {}, { "x-slicer-key": "wrong" })).status, 401);
    assert.equal((await post("shared/list", {}, { Origin: "https://evil.example" })).status, 403);

    // List hides dotfiles and escaping symlinks
    const list1 = await (await post("shared/list", {})).json();
    assert.equal(list1.ok, true);
    assert.equal(list1.label, "Test prints");
    assert.deepEqual(list1.entries.map((e) => e.name), ["part.stl"]);

    // Read existing file
    const read1 = await post("shared/read", { path: "part.stl" });
    assert.equal(read1.status, 200);
    assert.equal(await read1.text(), "solid box\nendsolid box\n");

    // Traversal and symlink escape rejected on read, list, mkdir, write
    assert.equal((await post("shared/read", { path: "../secret.txt" })).status, 400);
    assert.equal((await post("shared/read", { path: ".hidden" })).status, 400);
    assert.equal((await post("shared/read", { path: "escape.txt" })).status, 403);
    assert.equal((await post("shared/list", { path: "escape-dir" })).status, 403);
    assert.equal((await post("shared/mkdir", { path: "escape-dir/sub" })).status, 403);

    // Mkdir + binary write + overwrite check + read back
    const mk = await (await post("shared/mkdir", { path: "models/v2" })).json();
    assert.equal(mk.ok, true);

    const payload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02, 0x03]);
    const wr1 = await fetch(`${base}/shared/write`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-slicer-key": syncKey,
        Origin: "https://slicer.example.com",
        "x-shared-path": encodeURIComponent("models/v2/bracket.3mf"),
      },
      body: payload,
    });
    assert.equal(wr1.status, 200);
    assert.equal((await wr1.json()).bytes, payload.length);

    // Refuses overwrite when x-shared-overwrite=0
    const wrNoOv = await fetch(`${base}/shared/write`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-slicer-key": syncKey,
        Origin: "https://slicer.example.com",
        "x-shared-path": encodeURIComponent("models/v2/bracket.3mf"),
        "x-shared-overwrite": "0",
      },
      body: payload,
    });
    assert.equal(wrNoOv.status, 409);

    // Refuses writing through symlink or escaping path
    const wrSym = await fetch(`${base}/shared/write`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-slicer-key": syncKey,
        Origin: "https://slicer.example.com",
        "x-shared-path": encodeURIComponent("escape.txt"),
      },
      body: payload,
    });
    assert.equal(wrSym.status, 403);

    const wrEsc = await fetch(`${base}/shared/write`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-slicer-key": syncKey,
        Origin: "https://slicer.example.com",
        "x-shared-path": encodeURIComponent("escape-dir/pwn.3mf"),
      },
      body: payload,
    });
    assert.equal(wrEsc.status, 403);

    const read2 = await post("shared/read", { path: "models/v2/bracket.3mf" });
    assert.equal(read2.status, 200);
    assert.deepEqual(Buffer.from(await read2.arrayBuffer()), payload);
  } finally {
    h.stop();
    configureAllowlist(null, () => {});
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(sharedDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("autoPair skips browser pairing code while still enforcing originsOnly, tunnel=false, and allowlist", async () => {
  const h = startHelper({
    tabHost: "127.0.0.1",
    tabPort: 0,
    origins: ["https://slicer.example.com"],
    originsOnly: true,
    allow: ["198.51.100.10"],
    search: false,
    tunnel: false,
    cloud: false,
    autoPair: true,
  }, { discover: false, loop: false, say: () => {} });

  try {
    const port = await h.tabPort;
    assert.equal((await rawUpgrade(port, "/", "https://evil.example")).status, 403);
    assert.equal((await rawUpgrade(port, "/", "https://slicers.boolean3d.com")).status, 403);
    assert.equal((await rawUpgrade(port, "/?to=127.0.0.1:80", "https://slicer.example.com")).status, 403);
    assert.equal((await rawUpgrade(port, "/", "https://slicer.example.com")).upgraded, true);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const inbox = [];
    let waiter = null;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (waiter) { const fn = waiter; waiter = null; fn(m); } else inbox.push(m);
    };
    const next = () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise((r) => waiter = r);

    ws.send(JSON.stringify({ op: "hello", camera_acks: true }));
    const hello = await next();
    assert.equal(hello.ev, "helper");
    assert.equal(hello.paired, true);

    // Non-allowed IP still refused even though auto-paired
    ws.send(JSON.stringify({ op: "detect", id: 1, ip: "198.51.100.99" }));
    const det = await next();
    assert.equal(det.ok, false);
    assert.match(det.error, /allow-list/i);
    ws.close();
  } finally {
    h.stop();
    configureAllowlist(null, () => {});
  }
});

test("chamberCamera matches P1/A1 models and chamberCameraStream decodes TLS port-6000 JPEG frames", async () => {
  const tls = await import("node:tls");
  const { execFileSync } = await import("node:child_process");

  assert.equal(chamberCamera("C12"), true);
  assert.equal(chamberCamera("C11"), true);
  assert.equal(chamberCamera("N1"), true);
  assert.equal(chamberCamera("N2S"), true);
  assert.equal(chamberCamera("BL-P001"), false);
  assert.equal(chamberCamera("O1S"), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b3d-cam-test-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost",
  ], { stdio: "ignore" });

  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  let receivedAuth = null;
  const srv = tls.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (sock) => {
    let acc = Buffer.alloc(0);
    sock.on("data", (d) => {
      acc = Buffer.concat([acc, d]);
      if (!receivedAuth && acc.length >= 80) {
        receivedAuth = acc.subarray(0, 80);
        const hdr = Buffer.alloc(16);
        hdr.writeUInt32LE(fakeJpeg.length, 0);
        // Send in two chunks to exercise stream reassembly
        sock.write(Buffer.concat([hdr, fakeJpeg.subarray(0, 5)]));
        setTimeout(() => sock.write(fakeJpeg.subarray(5)), 10);
      }
    });
  });

  try {
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address();
    const gotFrame = await new Promise((resolve, reject) => {
      const stop = chamberCameraStream({
        host: "127.0.0.1", port, code: "12345678", stallMs: 3000,
        onFrame: (jpeg) => { stop(); resolve(jpeg); },
        onEnd: (why) => { if (why) reject(new Error(why)); },
      });
    });

    assert.equal(receivedAuth.readUInt32LE(0), 0x40);
    assert.equal(receivedAuth.readUInt32LE(4), 0x3000);
    assert.equal(receivedAuth.subarray(16, 20).toString("utf8"), "bblp");
    assert.equal(receivedAuth.subarray(48, 56).toString("utf8"), "12345678");
    assert.deepEqual(gotFrame, fakeJpeg);
  } finally {
    srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
