import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { WatcherLifecycle } from "../runtime/watcher-engine.mjs";
import { applyLoadedToSession } from "../runtime/renderer-session.mjs";
import { activeTheme } from "../build/shared/core/active-theme.mjs";
import { themeDetails } from "../build/shared/core/theme-model.mjs";
import { MacOSReadAdapter } from "../build/shared/platforms/macos/read-adapter.mjs";

const run = promisify(execFile);
const repo = path.resolve(import.meta.dirname, "..");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const metadata = stat => ({ size: stat.size, mode: stat.mode, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });

test("renderer delayed application failure leaves cleanup to the publication owner", async () => {
  let rejectOld, current = "old", removals = 0;
  const failure = new Error("The old CDP response failed after a newer publication");
  const session = { evaluate(expression) {
    if (expression === "old-payload") return new Promise((_resolve, reject) => { rejectOld = reject; });
    if (expression.includes("__CODEX_DREAM_SKIN_DISABLED__ = true")) { removals++; current = "native"; return true; }
    assert.fail(`Unexpected renderer request: ${expression}`);
  } };
  const pending = applyLoadedToSession(session, { payload: "old-payload", theme: { id: "old" }, revision: "a".repeat(20) });
  const rejected = assert.rejects(pending, error => error === failure);
  current = "new-publication";
  rejectOld(failure);
  await rejected;
  assert.equal(current, "new-publication");
  assert.equal(removals, 0, "A helper without publication ownership cannot clear the renderer.");
});

test("macOS one-shot payload failure settles cleanup and closes every connection before rejecting", async () => {
  const source = await readFile(path.join(repo, "macos/scripts/injector.mjs"), "utf8");
  const start = source.indexOf("async function runOneShot(");
  const end = source.indexOf("export function earlyPayloadFor(", start);
  assert.ok(start >= 0 && end > start);
  for (const failureAt of ["removal", "error-ui", "none"]) {
    const loadError = new Error("payload load failed"), cleanupError = new Error(`${failureAt} cleanup failed`);
    const closed = [], removed = [];
    const first = { close() { closed.push("first"); } }, delayed = { close() { closed.push("delayed"); } };
    let enterDelayed, releaseDelayed, delayedFinished = false, finished = false;
    const entered = new Promise(resolve => { enterDelayed = resolve; });
    const waiting = new Promise(resolve => { releaseDelayed = resolve; });
    const context = {
      connectCodexTargets: async () => [{ session: first }, { session: delayed }],
      loadPayload: async () => { throw loadError; },
      presentOperationUi: async (session, _token, state) => {
        if (state === "error") {
          assert.equal(delayedFinished, true, "Operation errors must wait for every native removal.");
          if (failureAt === "error-ui" && session === first) throw cleanupError;
        }
      },
      removeFromSession: async session => {
        removed.push(session);
        if (session === first && failureAt === "removal") throw cleanupError;
        if (session === delayed) { enterDelayed(); await waiting; delayedFinished = true; }
      },
    };
    vm.runInNewContext(source.slice(start, end) + "globalThis.run = runOneShot;", context);
    const pending = context.run({ mode: "once", operationToken: "fixture-token", themeDir: "fixture" }).then(
      value => { finished = true; return { value }; },
      error => { finished = true; return { error }; },
    );
    try {
      await entered;
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(finished, false, "A failed window cannot end the one-shot while another removal is still running.");
      assert.deepEqual(closed, []);
    } finally { releaseDelayed(); }
    const { error } = await pending;
    assert.deepEqual(removed, [first, delayed]);
    assert.equal(delayedFinished, true);
    assert.deepEqual(closed, ["first", "delayed"], "Every connected WebSocket must close even when cleanup rejects.");
    if (failureAt === "none") assert.equal(error, loadError);
    else {
      assert.equal(error.name, "AggregateError");
      assert.deepEqual([...error.errors], [loadError, cleanupError], "Preserve the original payload error and the cleanup failure.");
    }
  }
});

test("macOS one-shot closes all connections when progress UI rejects before or during application", async () => {
  const source = await readFile(path.join(repo, "macos/scripts/injector.mjs"), "utf8");
  const start = source.indexOf("async function runOneShot(");
  const end = source.indexOf("export function earlyPayloadFor(", start);
  assert.ok(start >= 0 && end > start);
  for (const failureAt of ["initial-loading", "application-error-ui"]) {
    const closed = [], applied = [], removed = [];
    const first = { close() { closed.push("first"); } }, next = { close() { closed.push("next"); } };
    const uiError = new Error(`${failureAt} failed`), applyError = new Error("first window application failed");
    let loads = 0;
    const context = {
      connectCodexTargets: async () => [
        { target: { id: "first" }, session: first }, { target: { id: "next" }, session: next },
      ],
      loadPayload: async () => { loads++; return { theme: { id: "fixture", name: "Fixture" }, revision: "fixture" }; },
      presentOperationUi: async (session, _token, state) => {
        if (session === first && (failureAt === "initial-loading" && state === "loading" || state === "error")) throw uiError;
      },
      bestEffortOperationUi: async () => {},
      applyLoadedToSession: async session => { applied.push(session); throw applyError; },
      removeFromSession: async session => { removed.push(session); },
    };
    vm.runInNewContext(source.slice(start, end) + "globalThis.run = runOneShot;", context);
    await assert.rejects(context.run({ mode: "once", operationToken: "fixture-token", themeDir: "fixture" }), error => error === uiError);
    assert.deepEqual(closed, ["first", "next"], "A progress failure must close later unprocessed connections as well as the failing window.");
    assert.equal(loads, failureAt === "initial-loading" ? 0 : 1);
    assert.deepEqual(applied, failureAt === "initial-loading" ? [] : [first]);
    assert.deepEqual(removed, failureAt === "initial-loading" ? [] : [first]);
  }
});

test("macOS deferred setup keeps its connection and applies the latest payload on return", async () => {
  const source = await readFile(path.join(repo, "macos/scripts/injector.mjs"), "utf8");
  const start = source.indexOf("          record.resumeSetup = async (deferred = true) => {");
  const end = source.indexOf("          if (!pausing && lifecycle.canMutate(connectionEpoch)) await watchVisibility", start);
  assert.ok(start >= 0 && end > start);
  for (const gate of ["hidden", "power", "visibility-race", "power-during-verification"]) {
    let hidden = gate === "hidden" || gate === "visibility-race", resumes = 0;
    const calls = [], record = { ready: false, earlyRevision: "A" };
    record.resumeVisible = () => { resumes++; };
    const session = { closed: false, evaluate: async expression => {
      if (expression !== "document.hidden") return false;
      const sampled = hidden;
      if (gate === "visibility-race") hidden = false;
      return sampled;
    } };
    const lifecycle = new WatcherLifecycle({ sessionFor: value => value.session });
    record.session = session;
    lifecycle.sessions.set("fixture", record);
    const context = {
      record, session, lifecycle, target: { id: "fixture" }, powerSuspended: gate === "power",
      desiredPayload: { revision: "A", payload: "A", theme: { id: "fixture", name: "A" } },
      activeOperation: null, recoveryOperation: null, pauseRecovery: null, options: { timeoutMs: 1 },
      nextOperationToken: () => "fixture-token", presentOperationUi: async () => {},
      registerEarlyForRecord: async (_record, _payload, revision) => { calls.push(["early", revision]); return "early-B"; },
      removeEarlyIdentifier: async () => {}, invalidateEarly: async () => assert.fail("Connection must remain usable"),
      applyLoadedToSession: async (connected, payload) => { assert.equal(connected, session); calls.push(["apply", payload.revision]); },
      bindMediaFileToSession: async () => assert.fail("New payload must be applied"),
      waitForVerifiedSession: async (connected, _timeout, _theme, revision) => {
        assert.equal(connected, session); calls.push(["verify", revision]);
        if (gate === "power-during-verification" && revision === "A") {
          context.powerSuspended = true; return { pass: false, checks: { documentVisible: true } };
        }
        return { pass: true };
      }, console: { log() {} },
    };
    vm.runInNewContext(source.slice(start, end), context);
    await record.resumeSetup(false);
    assert.equal(record.waitingForVisibility, true);
    assert.equal(record.ready, false);
    assert.deepEqual(calls, gate === "power-during-verification" ? [["apply", "A"], ["verify", "A"]] : [],
      "A deferred page must not repeatedly inject or verify.");
    assert.equal(resumes, gate === "visibility-race" ? 1 : 0, "A visibility change during sampling must not be lost.");
    calls.length = 0;
    context.desiredPayload = { revision: "B", payload: "B", theme: { id: "fixture", name: "B" } };
    context.powerSuspended = false; hidden = false;
    await record.resumeSetup();
    assert.deepEqual(calls, [["early", "B"], ["apply", "B"], ["verify", "B"]]);
    assert.equal(record.ready, true);
    assert.equal(record.waitingForVisibility, false);
    assert.equal(lifecycle.sessions.get("fixture"), record);
    assert.equal(session.closed, false);
  }
});

test("macOS failed refresh removes every window and navigation cannot restore a skin", async () => {
  const source = await readFile(path.join(repo, "macos/scripts/injector.mjs"), "utf8");
  const start = source.indexOf("  const refreshPayload = async () => {");
  const end = source.indexOf("  const queuePayloadRefresh =", start);
  const eventStart = source.indexOf('          session.on("Page.loadEventFired", () => {');
  const eventEnd = source.indexOf("          const initialOperation = activeOperation;", eventStart);
  assert.ok(start >= 0 && end > start && eventStart >= 0 && eventEnd > eventStart);
  assert.ok(source.includes("const bootstrapPayload = desiredPayload;") && source.includes("const setupPayload = desiredPayload;"));
  for (const compatible of [true, false]) {
    const theme = { id: "fixture", name: "Fixture", opacityUpdateKey: "a".repeat(64), artMetadata: { video: true } };
    const original = { revision: "A", theme, payload: "A", mediaFilePath: "fixture.mp4", timings: { buildMs: 1 } };
    const updated = { ...original, revision: "B", payload: "B", theme: { ...theme, opacityUpdateKey: (compatible ? "a" : "b").repeat(64) } };
    let navigate, stateWrites = 0;
    const session = { closed: false, on(_event, callback) { navigate = callback; } };
    const record = { session, ready: true, needsLoadFallback: false, earlyScriptId: null, earlyScriptIds: new Set() };
    const lifecycle = new WatcherLifecycle({ sessionFor: value => value.session });
    lifecycle.sessions.set("fixture", record);
    const other = { session: { closed: false }, ready: true };
    lifecycle.sessions.set("other", other);
    const calls = [];
    const removed = [];
    const context = {
      current: original, desiredPayload: original, desiredOpacityOnly: false, publication: updated,
      lifecycle, sessions: lifecycle.sessions, session, record, target: { id: "fixture" },
      options: { timeoutMs: 1 }, waitForTargetSetups: async () => {},
      loadPayload: async () => context.publication, activeOperation: null, applyGeneration: 0, nextOperationToken: () => "fixture-token",
      presentOperationUi: async () => {}, registerEarlyForRecord: async () => "early", removeEarlyIdentifier: async () => {},
      applyLoadedToSession: async (_session, payload, options) => calls.push([payload.revision, options?.opacityOnly === true]),
      waitForVerifiedSession: async () => ({ pass: false }), setTimeout: callback => callback(), console: { log() {}, error() {} },
      invalidateEarly: async () => {}, removeFromSession: async connected => removed.push(connected),
      persistNativePanelState: async (_options, isCurrent, cleanup) => { assert.equal(isCurrent(), true); await cleanup(); stateWrites++; return true; },
    };
    const cleanupStart = source.indexOf("  const showNativePanel = async");
    const cleanupEnd = source.indexOf("  const restoreAfterAbortedPause =", cleanupStart);
    vm.runInNewContext(source.slice(cleanupStart, cleanupEnd) + source.slice(start, end) + source.slice(eventStart, eventEnd) + "globalThis.refresh = refreshPayload;", context);
    await assert.rejects(context.refresh, /showing the native panel/);
    assert.equal(context.current, original);
    assert.equal(context.desiredPayload, null);
    assert.equal(lifecycle.controlOnly, true);
    assert.equal(stateWrites, 1);
    assert.deepEqual(removed, [session, other.session]);
    assert.deepEqual(calls, [["B", compatible], ["B", compatible]]);
    navigate();
    await Promise.resolve();
    assert.equal(calls.length, 2, "Navigation after a failed refresh must leave both windows native.");
  }
});

test("macOS native cleanup commits resumable state only for its idle current watcher", async t => {
  const source = await readFile(path.join(repo, "macos/scripts/injector.mjs"), "utf8");
  const helperStart = source.indexOf("function isFreshBusyOperation(");
  const helperEnd = source.indexOf("async function watchOperationState(", helperStart);
  const cleanupStart = source.indexOf("  const showNativePanel = async");
  const cleanupEnd = source.indexOf("  const restoreAfterAbortedPause =", cleanupStart);
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "dreamskin-native-state-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "state.json"), operationState = path.join(directory, "operation-state.plist");
  const original = { schemaVersion: 4, session: "active", injectorMode: "full", injectorPid: 123, port: 9341,
    injectorPath: "fixture-injector", nodePath: "fixture-node", themeDir: "preserved-active-theme",
    appliedThemeId: "fixture", appliedThemeName: "Fixture", verifiedAt: "old-proof", sentinel: "preserve" };
  for (const scenario of ["idle", "applying", "pausing", "native-applying", "native-pausing", "native-success", "publish-during-invalidation", "publish-during-removal", "other-watcher", "old-epoch", "old-apply", "cleanup-failure", "superseded-cleanup", "lock-contention", "lock-timeout"]) {
    await writeFile(file, JSON.stringify({ ...original, ...(scenario === "other-watcher" ? { injectorPid: 456 } : {}) }));
    const before = await readFile(file, "utf8");
    const lifecycle = new WatcherLifecycle({ sessionFor: value => value.session });
    const record = { session: { closed: false } };
    lifecycle.sessions.set("fixture", record);
    let operation = { token: "123:1700000000000:1", status: "success", updatedAt: Date.now() / 1000 };
    if (["native-applying", "native-pausing"].includes(scenario)) operation.status = scenario.slice(7);
    let removals = 0, renderer = "old-publication", enterCleanup, releaseCleanup;
    const enteredCleanup = new Promise(resolve => { enterCleanup = resolve; });
    const cleanupWait = new Promise(resolve => { releaseCleanup = resolve; });
    const context = {
      options: { port: 9341, operationState }, lifecycle, sessions: lifecycle.sessions,
      activeOperation: ["applying", "pausing"].includes(scenario) ? { ...operation, status: scenario } : null,
      applyGeneration: 0, observedOperationToken: scenario === "native-success" ? "older-operation" : operation.token,
      desiredPayload: { theme: { id: "fixture" } }, desiredOpacityOnly: true,
      fs: { mkdir, readFile, writeFile, rename, rm, rmdir }, path, process: { pid: 123, execPath: "fixture-node" }, scriptPath: "fixture-injector",
      setTimeout,
      readOperationState: async () => operation,
      invalidateEarly: async () => {
        if (scenario === "superseded-cleanup") { context.applyGeneration++; lifecycle.transition("full", { invalidate: true }); }
        if (scenario === "publish-during-invalidation") { enterCleanup(); await cleanupWait; }
      },
      removeFromSession: async () => {
        removals++;
        if (scenario === "cleanup-failure") throw new Error("cleanup failed");
        if (scenario === "publish-during-removal") { enterCleanup(); await cleanupWait; }
        renderer = null;
      },
    };
    vm.runInNewContext(source.slice(helperStart, helperEnd) + source.slice(cleanupStart, cleanupEnd) + "globalThis.cleanup = showNativePanel;", context);
    const oldEpoch = lifecycle.epoch, oldGeneration = context.applyGeneration;
    if (scenario === "old-epoch") lifecycle.transition("full", { invalidate: true });
    if (scenario === "old-apply") context.applyGeneration++;
    const lock = path.join(directory, ".operation-state.lock");
    const publish = async () => {
      try { await mkdir(lock); }
      catch (error) { if (error.code === "EEXIST") return false; throw error; }
      try {
        operation = { ...operation, token: "123:1700000000001:2", status: "applying" };
        // Republish the same content: a revision comparison cannot replace mutual exclusion.
        renderer = "new-publication";
        await writeFile(file, JSON.stringify({ ...original, verifiedAt: "new-proof" }));
        operation = { ...operation, status: "success" };
        return true;
      } finally { await rmdir(lock); }
    };
    if (["lock-contention", "lock-timeout"].includes(scenario)) await mkdir(lock);
    const released = scenario === "lock-contention" ? new Promise((resolve, reject) => {
      setTimeout(() => rmdir(lock).then(resolve, reject), 40);
    }) : null;
    const concurrentPublication = scenario.startsWith("publish-during-");
    if (concurrentPublication) {
      const cleaning = context.cleanup(oldEpoch, oldGeneration);
      try {
        await Promise.race([enteredCleanup, cleaning.then(() => assert.fail("The cleanup must reach its awaited CDP step."))]);
        assert.equal(await readFile(path.join(lock, "owner"), "utf8"), "123");
        assert.equal(await publish(), false, "A native apply must acquire the same lock before changing the renderer.");
        assert.equal(operation.token, "123:1700000000000:1");
      } finally { releaseCleanup(); await cleaning; }
      assert.equal(renderer, null);
      assert.equal(JSON.parse(await readFile(file, "utf8")).session, "paused");
      assert.equal(await publish(), true, "The new apply can proceed after failure cleanup releases its lock.");
      assert.equal(await context.cleanup(oldEpoch, oldGeneration), false, "An unobserved new success must reject another old cleanup.");
      assert.equal(renderer, "new-publication");
    }
    else if (scenario === "cleanup-failure") await assert.rejects(context.cleanup(oldEpoch, oldGeneration), /cleanup failed/);
    else if (scenario === "lock-timeout") await assert.rejects(context.cleanup(oldEpoch, oldGeneration), /operation-state write lock/);
    else await context.cleanup(oldEpoch, oldGeneration);
    await released;
    const after = JSON.parse(await readFile(file, "utf8"));
    if (["idle", "lock-contention"].includes(scenario)) {
      assert.equal(after.session, "paused");
      assert.equal(after.injectorMode, "control");
      assert.ok(after.pausedAt && after.updatedAt);
      assert.equal(after.themeDir, original.themeDir, "Resume must retain the active publication.");
      assert.equal(after.injectorPid, original.injectorPid, "The existing control connection stays owned.");
      assert.equal(after.sentinel, original.sentinel);
      for (const key of ["appliedThemeId", "appliedThemeName", "verifiedAt"]) assert.equal(key in after, false);
    } else if (concurrentPublication) {
      assert.equal(context.applyGeneration, 0, "The regression must not depend on the delayed observer updating memory.");
      assert.equal(after.session, "active");
      assert.equal(after.appliedThemeId, original.appliedThemeId);
      assert.equal(after.verifiedAt, "new-proof");
    } else assert.equal(await readFile(file, "utf8"), before, `${scenario} cannot publish paused state`);
    if (["applying", "pausing", "native-applying", "native-pausing", "native-success", "other-watcher", "old-epoch", "old-apply", "superseded-cleanup", "lock-timeout"].includes(scenario)) {
      assert.equal(removals, 0, `${scenario} cannot remove the newer renderer`);
    }
    if (scenario === "lock-timeout") await rmdir(lock);
    else assert.equal((await readdir(directory)).includes(".operation-state.lock"), false);
  }
});

test("macOS failed multi-window cleanup holds publication until every CDP task settles", async t => {
  const source = await readFile(path.join(repo, "macos/scripts/injector.mjs"), "utf8");
  const helperStart = source.indexOf("function isFreshBusyOperation(");
  const helperEnd = source.indexOf("async function watchOperationState(", helperStart);
  const cleanupStart = source.indexOf("  const showNativePanel = async");
  const cleanupEnd = source.indexOf("  const restoreAfterAbortedPause =", cleanupStart);
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "dreamskin-multi-cleanup-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const lock = path.join(directory, ".operation-state.lock"), file = path.join(directory, "state.json");
  for (const delayedStep of ["invalidation", "removal"]) {
    const original = { injectorPid: 123, port: 9341, injectorPath: "fixture-injector", nodePath: "fixture-node", session: "active" };
    await writeFile(file, JSON.stringify(original));
    const lifecycle = new WatcherLifecycle({ sessionFor: value => value.session });
    const failed = { closed: false }, delayed = { closed: false };
    lifecycle.sessions.set("failed", { session: failed });
    lifecycle.sessions.set("delayed", { session: delayed });
    const failure = new Error("first window cleanup failed");
    let enterDelayed, releaseDelayed, finished = false, renderer = "old-publication";
    const entered = new Promise(resolve => { enterDelayed = resolve; });
    const waiting = new Promise(resolve => { releaseDelayed = resolve; });
    const operation = { token: "123:1700000000000:1", status: "success", updatedAt: Date.now() / 1000 };
    const context = {
      options: { port: 9341, operationState: path.join(directory, "operation-state.plist") },
      lifecycle, sessions: lifecycle.sessions, activeOperation: null, applyGeneration: 0,
      observedOperationToken: operation.token, desiredPayload: {}, desiredOpacityOnly: false,
      fs: { mkdir, readFile, writeFile, rename, rm, rmdir }, path, setTimeout,
      process: { pid: 123, execPath: "fixture-node" }, scriptPath: "fixture-injector",
      readOperationState: async () => operation,
      invalidateEarly: async record => {
        if (record.session === delayed && delayedStep === "invalidation") { enterDelayed(); await waiting; }
      },
      removeFromSession: async session => {
        if (session === failed) throw failure;
        if (delayedStep === "removal") { enterDelayed(); await waiting; }
        renderer = null;
      },
    };
    vm.runInNewContext(source.slice(helperStart, helperEnd) + source.slice(cleanupStart, cleanupEnd) + "globalThis.cleanup = showNativePanel;", context);
    const cleaning = context.cleanup().then(
      () => { finished = true; assert.fail("The original window failure must be reported."); },
      error => { finished = true; assert.equal(error, failure); },
    );
    try {
      await entered;
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(finished, false, "An early rejection must wait for the other window's CDP cleanup.");
      assert.equal(await readFile(path.join(lock, "owner"), "utf8"), "123");
      await assert.rejects(mkdir(lock), { code: "EEXIST" }, "A new native publication must remain excluded.");
      assert.equal(renderer, "old-publication");
    } finally { releaseDelayed(); await cleaning; }
    assert.equal(renderer, null);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), original, "Failed cleanup must not commit paused state.");
    await mkdir(lock);
    renderer = "new-publication";
    await rmdir(lock);
    assert.equal(renderer, "new-publication", "No old CDP cleanup remains after publication is unlocked.");
  }
});

test("macOS explicit apply resumes control mode and rejects an older failed callback", async () => {
  const source = await readFile(path.join(repo, "macos/scripts/injector.mjs"), "utf8");
  const helperStart = source.indexOf("function isFreshBusyOperation(");
  const helperEnd = source.indexOf("async function persistNativePanelState(", helperStart);
  const cleanupStart = source.indexOf("  const showNativePanel = async");
  const cleanupEnd = source.indexOf("  const restoreAfterAbortedPause =", cleanupStart);
  const watcherStart = source.indexOf("  const closeOperationWatcher = await watchOperationState(");
  const watcherEnd = source.indexOf("  // Old hosts do not support", watcherStart);
  const lifecycle = new WatcherLifecycle({ sessionFor: value => value.session });
  lifecycle.transition("control");
  const oldEpoch = lifecycle.epoch;
  const payload = { revision: "new", theme: { id: "new-theme" } };
  let signal, removals = 0;
  const context = {
    lifecycle, sessions: lifecycle.sessions, options: {}, activeOperation: null, applyGeneration: 0, observedOperationToken: null,
    desiredPayload: null, current: null, desiredOpacityOnly: false, pauseRecovery: null,
    operationSignalChain: Promise.resolve(), reloadChain: Promise.resolve(),
    watchOperationState: async (_path, callback) => { signal = callback; return () => {}; },
    wakeControlLoop() {}, waitForTargetSetups: async () => {}, loadPayload: async () => payload,
    releaseControlSessions: () => lifecycle.sessions.clear(), presentOperationUi: async () => {},
    removeFromSession: async () => { removals++; }, invalidateEarly: async () => {},
    persistNativePanelState: async () => assert.fail("Successful apply cannot publish a failed pause"),
    console: { error: error => assert.fail(String(error)) },
  };
  await vm.runInNewContext(source.slice(helperStart, helperEnd) + source.slice(cleanupStart, cleanupEnd) +
    "globalThis.cleanup = showNativePanel; (async () => {" + source.slice(watcherStart, watcherEnd) + "})()", context);
  const operation = { token: "123:1700000000000:2", updatedAt: Date.now() / 1000 };
  await signal({ ...operation, status: "applying" });
  await signal({ ...operation, status: "success" });
  assert.equal(lifecycle.controlOnly, false);
  assert.equal(context.current, payload);
  assert.equal(context.desiredPayload, payload);
  lifecycle.sessions.set("new-window", { session: { closed: false } });
  assert.equal(await context.cleanup(oldEpoch, 0), false);
  assert.equal(removals, 0, "A delayed rejection from before the apply must not strip its new window.");
  assert.equal(context.desiredPayload, payload);
  lifecycle.transition("control", { invalidate: true });
  context.desiredPayload = null;
  await signal({ ...operation, token: "123:1700000000001:3", status: "success" });
  assert.equal(lifecycle.controlOnly, false, "A completed short apply must resume even when debounce skipped applying.");
  assert.equal(context.desiredPayload, payload);
});

test("macOS opacity preparation uses a private sequential media cache without changing the active theme or user cache", {
  skip: process.platform !== "darwin", timeout: 60000,
}, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "dreamskin-opacity-prepare-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "isolated home"), temporary = path.join(root, "tmp");
  const state = path.join(home, "Library", "Application Support", "CodexDreamSkinStudio");
  const themeId = "opacity-video-fixture", library = path.join(state, "themes", themeId), active = path.join(state, "theme");
  const requests = path.join(state, "manager-operations", "requests");
  const cacheParent = path.join(home, "Library", "Caches", "CodexDreamSkinManager", "media-v1");
  const project = path.join(home, "projects", "example", "README.md"), chat = path.join(home, ".codex", "sessions", "fixture.jsonl");
  for (const directory of [temporary, library, active, requests, path.dirname(project), path.dirname(chat)]) await mkdir(directory, { recursive: true });
  const projectBytes = Buffer.from("Synthetic project sentinel; never modify.\n");
  const chatBytes = Buffer.from('{"fixture":true,"text":"Synthetic chat sentinel; never modify."}\n');
  await writeFile(project, projectBytes); await writeFile(chat, chatBytes);

  const fixture = Buffer.from(await readFile(path.join(repo, "tests", "fixtures", "h264-32x18-2fps.mp4.base64"), "utf8"), "base64");
  // Appending a free box preserves the fixture's sample offsets and valid MP4 structure.
  const padding = Buffer.alloc(8 * 1024 * 1024 + 8);
  padding.writeUInt32BE(padding.length, 0); padding.write("free", 4, "ascii");
  const media = Buffer.concat([fixture, padding]), mediaHash = hash(media);
  const base = { schemaVersion: 1, id: themeId, name: "Opacity fixture", image: "background.mp4", category: "custom", tags: [],
    appearance: "auto", art: { focusX: 0.5, focusY: 0.5, bubbleOpacity: 0.1, surfaceOpacity: 0.2 } };
  const activeBytes = Buffer.from(JSON.stringify(base) + "\n");
  const libraryBytes = Buffer.from(JSON.stringify({ ...base, art: { ...base.art, surfaceOpacity: 0.03 } }) + "\n");
  await writeFile(path.join(active, "theme.json"), activeBytes); await writeFile(path.join(active, "background.mp4"), media);
  await writeFile(path.join(library, "theme.json"), libraryBytes); await writeFile(path.join(library, "background.mp4"), media);
  const stateBytes = Buffer.from(JSON.stringify({ schemaVersion: 4, session: "active", themeId, fixture: true }) + "\n");
  await writeFile(path.join(state, "state.json"), stateBytes);

  const adapter = new MacOSReadAdapter(repo, state);
  const local = (await adapter.inventory()).themes.find(value => value.ref.id === themeId);
  assert.ok(local);
  const selected = await themeDetails(local), activeLocal = await activeTheme(state, "macos");
  assert.ok(activeLocal);
  const baseline = await themeDetails(activeLocal);
  assert.notEqual(selected.revision, baseline.revision);
  const environment = { ...process.env, HOME: home, CFFIXED_USER_HOME: home, CODEX_HOME: path.join(home, ".codex"),
    TMPDIR: temporary, DREAMSKIN_PREVIEW: "1" };
  delete environment.NODE_OPTIONS;
  const defaultCaches = [];

  for (const kind of ["symlink", "corrupt", "symlink"]) {
    const id = randomUUID(), requestFile = path.join(requests, id + ".json");
    await writeFile(requestFile, JSON.stringify({ schemaVersion: 1, operationId: `${randomUUID()}:${randomUUID()}`, theme: selected.ref,
      expectedRevision: selected.revision, preflightFingerprint: "f".repeat(64), confirmed: false,
      refresh: { activeRevision: baseline.revision, runtimeSessionId: "c".repeat(64), opacityOnly: true } }));
    const recordFile = path.join(root, id + ".cache.json"), preload = path.join(root, id + ".preload.mjs");
    // Import the same module instance as the real worker to identify its default cache.
    // No functions are mocked; poisoning this isolated cache makes an accidental use fail.
    await writeFile(preload, `import { mkdir, writeFile, symlink, lstat } from "node:fs/promises";
import path from "node:path";
import { MEDIA_CACHE_ROOT } from ${JSON.stringify(pathToFileURL(path.join(repo, "macos", "scripts", "media-cache.mjs")).href)};
const file = path.join(MEDIA_CACHE_ROOT, ${JSON.stringify(mediaHash + ".mp4")});
await mkdir(MEDIA_CACHE_ROOT, { recursive: true, mode: 0o700 });
if (${JSON.stringify(kind)} === "symlink") await symlink(${JSON.stringify(project)}, file);
else await writeFile(file, "corrupt fixture cache", { mode: 0o600 });
const metadata = stat => ({ size: stat.size, mode: stat.mode, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
await writeFile(${JSON.stringify(recordFile)}, JSON.stringify({ root: MEDIA_CACHE_ROOT, directory: metadata(await lstat(MEDIA_CACHE_ROOT)), file: metadata(await lstat(file)) }));
`);
    const { stdout, stderr } = await run(process.execPath, ["--import", preload, path.join(repo, "build", "shared", "core", "apply-worker.mjs"),
      "prepare", repo, requestFile], { cwd: root, env: environment, timeout: 20000, maxBuffer: 1024 * 1024 });
    assert.equal(stderr, "");
    const result = JSON.parse(stdout), expectedDirectory = path.join(state, "manager-operations", "snapshots", id);
    assert.equal(result.directory, expectedDirectory); assert.equal(result.expectedRevision, selected.revision); assert.equal(result.video, true);
    assert.equal(JSON.parse(await readFile(path.join(result.directory, "theme.json"), "utf8")).art.surfaceOpacity, 0.03);
    const privateCache = path.join(result.directory, ".payload-cache"), privateMedia = path.join(privateCache, mediaHash + ".mp4");
    assert.deepEqual(await readdir(privateCache), [mediaHash + ".mp4"]);
    assert.equal((await lstat(privateMedia)).isSymbolicLink(), false);
    assert.equal(hash(await readFile(privateMedia)), mediaHash);

    const originalCache = JSON.parse(await readFile(recordFile, "utf8"));
    assert.equal(path.dirname(originalCache.root), cacheParent);
    defaultCaches.push({ ...originalCache, kind });
    assert.deepEqual((await readdir(cacheParent)).sort(), defaultCaches.map(value => path.basename(value.root)).sort());
    for (const cached of defaultCaches) {
      const poisoned = path.join(cached.root, mediaHash + ".mp4");
      assert.deepEqual(metadata(await lstat(cached.root)), cached.directory);
      assert.deepEqual(await readdir(cached.root), [mediaHash + ".mp4"]);
      assert.deepEqual(metadata(await lstat(poisoned)), cached.file);
      if (cached.kind === "symlink") assert.equal(await readlink(poisoned), project);
      else assert.equal(await readFile(poisoned, "utf8"), "corrupt fixture cache");
    }
    assert.deepEqual(await readFile(path.join(active, "theme.json")), activeBytes);
    assert.deepEqual(await readFile(path.join(library, "theme.json")), libraryBytes);
    assert.deepEqual(await readFile(path.join(state, "state.json")), stateBytes);
    assert.equal(hash(await readFile(path.join(active, "background.mp4"))), mediaHash);
    assert.equal(hash(await readFile(path.join(library, "background.mp4"))), mediaHash);
    assert.deepEqual(await readFile(project), projectBytes); assert.deepEqual(await readFile(chat), chatBytes);
  }
});
