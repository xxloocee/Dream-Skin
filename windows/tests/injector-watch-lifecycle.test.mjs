import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import vm from "node:vm";
import { clearFailedWatchAttempt, nextIdentityReconnectDelay } from "../scripts/injector.mjs";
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

test("an old watcher epoch cannot request native cleanup", async () => {
  const lifecycle = new WatcherLifecycle();
  const oldEpoch = lifecycle.epoch;
  lifecycle.transition("full", { invalidate: true });
  let calls = 0;
  assert.equal(await clearFailedWatchAttempt(lifecycle, oldEpoch, { publication: "old" }, async () => {
    calls += 1;
    return { accepted: true };
  }), false);
  assert.equal(calls, 0);
});

test("native cleanup invalidates first and waits for pending decode to finish", async () => {
  const lifecycle = new WatcherLifecycle();
  const epoch = lifecycle.epoch;
  const events = [];
  lifecycle.beginTargetSetup();
  const clearing = clearFailedWatchAttempt(lifecycle, epoch, { publication: "a" }, async () => {
    events.push("native-remove");
    return { accepted: true };
  });
  assert.equal(lifecycle.canMutate(epoch), false);
  assert.deepEqual(events, []);
  events.push("decode-finished", "early-script-revoked");
  lifecycle.finishTargetSetup();
  assert.equal(await clearing, true);
  assert.deepEqual(events, ["decode-finished", "early-script-revoked", "native-remove"]);
});

// Evaluate the actual watcher with isolated I/O. No real renderer, native
// publication, user state or background child process participates.
async function watchFixture({ captures = [{ publication: "a" }], connect, probe, apply, clear, polls = 4 } = {}) {
  const events = [];
  let lifecycle;
  let stopped;
  let poll = 0;
  let ownerIndex = 0;
  let paused = false;
  const sessions = new Map();
  const targets = [{ id: "healthy" }, { id: "new-window" }];
  const context = {
    WatcherLifecycle: class extends WatcherLifecycle {
      constructor() { super(); lifecycle = this; }
    },
    DiscoveryRetry: class { succeed() {} fail() { return { retryMs: 1, shouldLog: false }; } },
    CdpIdentityMismatchError: class extends Error {},
    connectBrowserIdentityAnchor: async () => ({ closed: false, close() { this.closed = true; } }),
    watchFailurePlatformCall: async (action, options, owner) => {
      if (action === "CaptureFailureOwner") {
        const value = captures[Math.min(ownerIndex++, captures.length - 1)];
        events.push(["capture", value]);
        return { owner: value };
      }
      events.push(["clear", owner]);
      const result = clear ? await clear(owner, events) : { accepted: true };
      if (result.accepted) paused = true;
      return result;
    },
    clearFailedWatchAttempt,
    fileExists: async () => paused,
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
    removeFromSession: async () => {},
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

test("load failure waits for pending new-window decode and revokes its early script before removal", async () => {
  let healthyCalls = 0;
  const result = await watchFixture({ apply: async (session, payload, { events, sessions, lifecycle }) => {
    if (session.id === "healthy" && ++healthyCalls > 1) throw new Error("reinject failed");
    if (session.id !== "new-window") return;
    const epoch = lifecycle.epoch;
    sessions.get("healthy").listeners["Page.loadEventFired"]();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(lifecycle.canMutate(epoch), false);
    assert.equal(events.some(([event]) => event === "clear"), false);
    events.push(["decode-finished"]);
  } });
  const clearIndex = result.events.findIndex(([event]) => event === "clear");
  assert.ok(clearIndex > result.events.findIndex(([event]) => event === "decode-finished"));
  assert.ok(clearIndex > result.events.findIndex(([event, id]) => event === "revoke" && id === "early-new-window"));
  assert.ok(clearIndex > result.events.findIndex(([event, id]) => event === "close" && id === "new-window"));
});

test("an owner busy at startup is recaptured on normal polls before watcher application", async () => {
  const owner = { publication: "ready" };
  const result = await watchFixture({ captures: [null, null, owner] });
  const capturedReady = result.events.findIndex(([event, value]) => event === "capture" && value === owner);
  assert.ok(capturedReady >= 0);
  assert.ok(result.events.findIndex(([event]) => event === "load") > capturedReady);
  assert.ok(result.events.findIndex(([event]) => event === "apply") > capturedReady);
});

test("busy cleanup retries only the original owner and discards failure after replacement", async () => {
  const ownerA = { publication: "a" };
  const ownerB = { publication: "b" };
  let failed = false;
  const result = await watchFixture({ captures: [ownerA, null, ownerB, ownerB], polls: 6,
    apply: async () => { if (!failed) { failed = true; throw new Error("apply failed"); } },
    clear: async () => ({ accepted: false }),
  });
  assert.deepEqual(result.events.filter(([event]) => event === "clear").map(([, owner]) => owner), [ownerA]);
  assert.ok(result.events.filter(([event]) => event === "load").length >= 2);
});

test("a busy native removal is retried when the same owner becomes ready", async () => {
  const owner = { publication: "a" };
  let attempts = 0;
  const result = await watchFixture({ captures: [owner],
    apply: async () => { throw new Error("apply failed"); },
    clear: async () => ({ accepted: ++attempts > 1 }),
  });
  assert.deepEqual(result.events.filter(([event]) => event === "clear").map(([, value]) => value), [owner, owner]);
});

test("native watcher cleanup owns the publication, active files, watcher, and operation lock", { skip: process.platform !== "win32" }, async t => {
  const source = await fs.readFile(path.join(here, "../scripts/platform-theme.ps1"), "utf8");
  const native = source.slice(source.indexOf("function Get-ManagerFailureOwner"), source.indexOf("function Get-ManagerInjectorStatus"));
  const execute = promisify(execFile);
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "dream-watch-owner-"));
  try {
    for (const scenario of ["current", "publication", "same-bytes-publication", "active-stamp", "watcher", "busy-lock"]) {
      await t.test(scenario, async () => {
        const stateRoot = path.join(temporary, scenario, "皮肤");
        const active = path.join(stateRoot, "active-theme");
        const statePath = path.join(stateRoot, "state.json");
        const currentPath = path.join(stateRoot, "manager-operations", "current.json");
        await fs.mkdir(active, { recursive: true });
        await fs.mkdir(path.dirname(currentPath), { recursive: true });
        // Malformed JSON is intentional: ownership capture must not parse it.
        await fs.writeFile(path.join(active, "theme.json"), "invalid theme json");
        const state = { injectorPid: 321, injectorStartedAt: "2026-11-30T00:00:00Z", injectorPath: "C:\\皮肤\\injector.mjs",
          nodePath: "C:\\node.exe", browserId: "browser-a", port: 9335 };
        await fs.writeFile(statePath, JSON.stringify(state));
        await fs.writeFile(currentPath, JSON.stringify({ requestFile: "old.json", revision: "same-theme-bytes" }));
        const call = async (action, owner = null, busy = false) => {
          const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$StateRoot = ${quote(stateRoot)}
$paths = [pscustomobject]@{ State = ${quote(statePath)}; Active = ${quote(active)} }
$WatcherPid = 321
$Action = ${quote(action)}
$FailureOwner = ${quote(owner ? Buffer.from(JSON.stringify(owner)).toString("base64") : "")}
$script:events = [Collections.Generic.List[string]]::new()
$script:held = $false
function Enter-DreamSkinOperationLock {
  if (${busy ? "$true" : "$false"}) { throw 'busy operation' }
  $script:held = $true
  $script:events.Add('lock')
  return 1
}
function Exit-DreamSkinOperationLock { param($Mutex); $script:events.Add('unlock'); $script:held = $false }
function Read-DreamSkinState { param($Path); [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json }
function Read-DreamSkinUtf8File { param($Path); [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) }
function Set-DreamSkinPaused {
  param($Paused, $StateRoot)
  if (-not $script:held) { throw 'pause without operation lock' }
  $script:events.Add('pause')
}
function Invoke-DreamSkinLiveRemove {
  param($StateRoot)
  if (-not $script:held) { throw 'remove without operation lock' }
  $script:events.Add('remove')
  return [pscustomobject]@{ Removed = $true }
}
$result = & {
${native}
}
[ordered]@{ result = ($result | ConvertFrom-Json); events = @($script:events.ToArray()) } | ConvertTo-Json -Depth 12 -Compress
`;
          const { stdout } = await execute(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
            ["-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, timeout: 15000 });
          return JSON.parse(stdout.trim());
        };
        const captured = await call("CaptureFailureOwner");
        const owner = captured.result.owner;
        assert.ok(owner);
        // Windows runners may expose the temp directory through an 8.3 alias.
        assert.equal(await fs.realpath(owner.files[0].path), await fs.realpath(path.join(active, "theme.json")));
        assert.equal(typeof owner.files[0].modified, "string");
        assert.deepEqual(captured.events, []);
        const busyCapture = await call("CaptureFailureOwner", null, true);
        assert.deepEqual(busyCapture.result.owner, owner);
        assert.deepEqual(busyCapture.events, []);
        if (scenario === "publication" || scenario === "same-bytes-publication") {
          await fs.writeFile(currentPath, JSON.stringify({ requestFile: "new.json", revision: scenario === "publication" ? "new-theme-bytes" : "same-theme-bytes" }));
        } else if (scenario === "active-stamp") {
          await fs.appendFile(path.join(active, "theme.json"), " changed");
        } else if (scenario === "watcher") {
          await fs.writeFile(statePath, JSON.stringify({ ...state, injectorStartedAt: "2026-11-30T00:01:00Z" }));
        }
        const outcome = await call("ClearFailedTheme", owner, scenario === "busy-lock");
        assert.equal(outcome.result.accepted, scenario === "current");
        assert.deepEqual(outcome.events, scenario === "current" ? ["lock", "pause", "remove", "unlock"]
          : scenario === "busy-lock" ? [] : ["lock", "unlock"]);
      });
    }
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
});
