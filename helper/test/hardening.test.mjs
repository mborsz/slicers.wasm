import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { startHelper } from "../bambu-home/helper.mjs";
import { configureAllowlist, isAllowedHost, assertAllowedHost } from "../bambu-home/allowlist.mjs";
import { originAllowed } from "../bambu-home/pairing.mjs";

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
