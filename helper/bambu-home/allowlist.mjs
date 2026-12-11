// farm-helper/bambu-home/allowlist.mjs — optional target allow-list for self-hosted deployments.
// When configured ("allow": ["<ip-or-host>", ...]), only listed targets may be contacted; an empty array blocks all.
// When unconfigured (null/undefined), no restriction is applied (default upstream behaviour). MIT licence (LICENSE).

import dns from "node:dns/promises";
import net from "node:net";

let enabled = false;
let allowed = new Set();

function normalize(value) {
  const s = String(value ?? "").trim().toLowerCase();
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  return v4 ? v4[1] : s;
}

/**
 * Configure the target allow-list.
 * Pass `null` or `undefined` to disable filtering; pass an array of IP addresses / hostnames to enforce it.
 */
export function configureAllowlist(entries, say = console.log) {
  if (!Array.isArray(entries)) {
    enabled = false;
    allowed = new Set();
    return;
  }
  enabled = true;
  const next = new Set();
  const names = [];
  for (const raw of entries) {
    const norm = normalize(raw);
    if (!norm) continue;
    next.add(norm);
    if (!net.isIP(norm)) names.push(norm);
  }
  allowed = next;
  if (names.length) {
    Promise.all(
      names.map((h) =>
        dns.lookup(h, { all: true })
          .then((list) => { for (const a of list) allowed.add(normalize(a.address)); })
          .catch((err) => say(`allowlist: could not resolve ${h}: ${err.message}`))
      )
    );
  }
  say(`allowlist active (${allowed.size} target${allowed.size === 1 ? "" : "s"})`);
}

export function isAllowlistEnabled() {
  return enabled;
}

/** Literal/resolved IP targets currently in the allow-list (empty when allow-list is disabled). */
export function allowedIPs() {
  if (!enabled) return [];
  return [...allowed].filter((t) => net.isIP(t) !== 0);
}

export function isAllowedHost(target) {
  if (!enabled) return true;
  const norm = normalize(target);
  return norm.length > 0 && allowed.has(norm);
}

export function assertAllowedHost(target) {
  if (!isAllowedHost(target)) {
    const err = new Error(`Refused target "${String(target ?? "")}": not in helper allow-list.`);
    err.code = "NOT_ALLOWED";
    throw err;
  }
}
