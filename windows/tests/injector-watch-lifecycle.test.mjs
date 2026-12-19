import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { nextIdentityReconnectDelay } from "../scripts/injector.mjs";
import { WatcherLifecycle } from "../scripts/watcher-engine.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const injectorSource = await fs.readFile(path.join(here, "../scripts/injector.mjs"), "utf8");

test("identity reconnect keeps the original browser identity and backs off", () => {
  assert.equal(nextIdentityReconnectDelay(1), 500);
  assert.equal(nextIdentityReconnectDelay(2), 1000);
  assert.equal(nextIdentityReconnectDelay(5), 8000);
  assert.equal(nextIdentityReconnectDelay(6), 10000);
  assert.equal(nextIdentityReconnectDelay(0), 500);
});

test("watcher revalidates identity on every target discovery and does not stop on transient closure", () => {
  assert.match(
    injectorSource,
    /targets = await listAppTargets\(options\.port, options\.browserId\)/,
  );
  assert.match(injectorSource, /const reconnectIdentityAnchor = async \(\) =>/);
  assert.match(injectorSource, /connectBrowserIdentityAnchor\(options\.port, options\.browserId\)/);
  assert.doesNotMatch(
    injectorSource,
    /original CDP browser identity closed; watcher is stopping instead of reconnecting/,
  );
  assert.match(
    injectorSource,
    /CDP browser identity changed during handoff; watcher is stopping/,
  );
});

// Evaluate the actual watcher with isolated I/O. No real renderer, native
// publication, user state or background child process participates.
async function watchFixture({ connect, probe, apply, polls = 4 } = {}) {
  const events = [];
  let lifecycle;
  let stopped;
  let poll = 0;
  const sessions = new Map();
  const targets = [{ id: "healthy" }, { id: "new-window" }];
  const context = {
    WatcherLifecycle: class extends WatcherLifecycle {
      constructor() { super(); lifecycle = this; }
    },
    DiscoveryRetry: class { succeed() {} fail() { return { retryMs: 1, shouldLog: false }; } },
    CdpIdentityMismatchError: class extends Error {},
    connectBrowserIdentityAnchor: async () => ({ closed: false, close() { this.closed = true; } }),
    fileExists: async () => false,
    loadTheme: async () => ({ fingerprint: "same", sourceStamp: "stamp" }),
    loadPayload: async () => {
      events.push(["load"]);
      return { payload: "payload", fingerprint: "same", sourceStamp: "stamp", mediaFilePath: "video", theme: { id: "theme", artMetadata: { video: true } } };
    },
    readThemeSourceStamp: async () => "stamp",
    STRONG_THEME_AUDIT_MS: 30000,
    listAppTargets: async () => {
      if (++poll > polls) stopped();
      return targets;
    },
    connectTarget: async target => {
      if (connect) await connect(target, events);
      const session = {
        id: target.id, closed: false, listeners: {},
        close() { this.closed = true; events.push(["close", target.id]); },
        on(event, callback) { this.listeners[event] = callback; },
        evaluate: async () => false,
      };
      sessions.set(target.id, session);
      return session;
    },
    waitForCodexProbe: async session => {
      events.push(["probe", session.id]);
      return probe ? await probe(session) : { codex: true };
    },
    registerEarlyPayload: async session => {
      events.push(["register", session.id]);
      return `early-${session.id}`;
    },
    removeEarlyPayload: async (session, id) => { if (id) events.push(["revoke", id]); },
    earlyPayloadFor: () => "early",
    applyLoadedToSession: async (session, payload) => {
      events.push(["apply", session.id]);
      if (apply) await apply(session, payload, { events, sessions, lifecycle });
    },
    bindMediaFileToSession: async () => {},
    removeFromSession: async session => { events.push(["remove", session.id]); },
    diagnostics: { log() {}, error() {} },
    process: { on(event, callback) { if (event === "SIGTERM") stopped = callback; } },
    setTimeout: (callback) => setImmediate(callback),
    Date, JSON, Promise, Map, Set,
  };
  const source = injectorSource.slice(injectorSource.indexOf("async function runWatch(options)"), injectorSource.indexOf("async function main(options)"));
  const run = vm.runInNewContext(`(${source})`, context);
  await run({ port: 9335, browserId: "browser", themeDir: "fixture", pauseFile: "fixture/paused" });
  return { events, sessions, lifecycle };
}

test("a target that closes during connection never requests global removal", async () => {
  const result = await watchFixture({ connect: async target => {
    if (target.id === "new-window") throw new Error("target closed");
  } });
  assert.equal(result.events.filter(([event]) => event === "clear").length, 0);
  assert.equal(result.events.filter(([event, id]) => event === "apply" && id === "healthy").length, 1);
});

test("a target probe failure revokes its early script without global cleanup", async () => {
  const result = await watchFixture({ probe: async session => {
    if (session.id === "new-window") throw new Error("target closed during probe");
    return { codex: true };
  } });
  const registration = result.events.findIndex(([event, id]) => event === "register" && id === "new-window");
  const probe = result.events.findIndex(([event, id]) => event === "probe" && id === "new-window");
  const revocation = result.events.findIndex(([event, id]) => event === "revoke" && id === "early-new-window");
  assert.ok(registration >= 0 && probe > registration && revocation > probe);
  assert.equal(result.events.filter(([event]) => event === "clear").length, 0);
  assert.equal(result.events.filter(([event, id]) => event === "apply" && id === "new-window").length, 0);
});

test("a transient apply failure never requests global skin removal", async () => {
  let failures = 1;
  const result = await watchFixture({ apply: async () => {
    if (failures-- > 0) throw new Error("transient apply failure");
  } });
  assert.equal(result.events.some(([event]) => event === "remove"), false, "A failed target must not remove the active skin.");
});
