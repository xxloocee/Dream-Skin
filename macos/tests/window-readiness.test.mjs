import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assessRendererVerification,
  classifyNativeWindowError,
  classifyNativeWindowResponse,
  inspectNativeWindow,
} from "../scripts/injector.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const macosRoot = path.resolve(here, "..");
const startPath = path.join(macosRoot, "scripts", "start-dream-skin-macos.sh");
const commonPath = path.join(macosRoot, "scripts", "common-macos.sh");
const [startSource, commonSource] = await Promise.all([
  fs.readFile(startPath, "utf8"),
  fs.readFile(commonPath, "utf8"),
]);
const injectorSource = await fs.readFile(path.join(macosRoot, "scripts", "renderer-verification.mjs"), "utf8");

const exactPayload = {
  skinVersion: "test-version",
  expectedThemeId: "theme-exact",
  expectedRevision: "revision-exact",
};
const readyNativeWindow = classifyNativeWindowResponse({
  windowId: 7,
  bounds: { width: 1200, height: 780, windowState: "normal" },
});
const baseRenderer = {
  installed: true,
  version: exactPayload.skinVersion,
  themeId: exactPayload.expectedThemeId,
  revision: exactPayload.expectedRevision,
  stylePresent: true,
  businessClassPollution: 0,
  documentVisibility: "visible",
  viewport: { width: 1180, height: 740 },
  documentOverflow: { x: false, y: false },
  scope: { level: "L1", baseState: "thread", missingL1: [] },
  shell: { visible: true, width: 900, height: 740 },
  sidebar: { visible: true, width: 280, height: 740 },
  settings: null,
  homeRoute: false,
  homePresent: false,
  hero: null,
  visibleCardCount: 0,
  suggestionLabels: [],
  suggestionLabelColorsMatch: true,
  projectButton: null,
  composer: null,
};

assert.equal(readyNativeWindow.status, "ready");
assert.equal(assessRendererVerification(baseRenderer, readyNativeWindow, exactPayload).pass, true);

// Codex 26.721.x sometimes renders game-source/home suggestions before
// home-icon. In that interval homeRoute is already a real [role=main], so
// verification must use it when the stricter home-route selector is late.
assert.match(
  injectorSource,
  /const home = visibleQuery\(\$\{selectorLiteral\("home-route"\)\}\) \?\? homeRoute;/,
  "Home verification must fall back to the already-resolved semantic home route (#306).",
);
assert.equal(
  assessRendererVerification({
    ...baseRenderer,
    scope: { level: "L1", baseState: "home", missingL1: [] },
    homeRoute: true,
    homePresent: true,
    hero: { visible: true, width: 800, height: 520 },
  }, readyNativeWindow, exactPayload).pass,
  true,
  "A visible fallback home container must satisfy the ordinary home verification gate.",
);
assert.equal(
  assessRendererVerification({
    ...baseRenderer,
    scope: { level: "L1", baseState: "home", missingL1: [] },
    homeRoute: false,
    homePresent: false,
    genericMain: { visible: true, width: 900, height: 640 },
    genericInput: { visible: true, width: 620, height: 80 },
  }, readyNativeWindow, exactPayload).pass,
  true,
  "A cached Home scope must not reject a visible L1 thread with its main and composer.",
);

const windowCalls = [];
assert.equal((await inspectNativeWindow({
  target: { id: "target-main" },
  async send(method, params, timeoutMs) {
    windowCalls.push({ method, params, timeoutMs });
    return { windowId: 9, bounds: { width: 900, height: 640, windowState: "normal" } };
  },
})).status, "ready");
assert.deepEqual(windowCalls, [{
  method: "Browser.getWindowForTarget",
  params: { targetId: "target-main" },
  timeoutMs: 1500,
}]);

const minimized = classifyNativeWindowResponse({
  windowId: 7,
  bounds: { width: 1200, height: 780, windowState: "minimized" },
});
assert.equal(minimized.status, "not-ready");
assert.equal(assessRendererVerification(baseRenderer, minimized, exactPayload).pass, false);

const hiddenRenderer = { ...baseRenderer, documentVisibility: "hidden" };
assert.equal(
  assessRendererVerification(hiddenRenderer, readyNativeWindow, exactPayload).pass,
  false,
  "A hidden renderer must not verify even when CDP still reports window bounds.",
);

// Codex 26.721.x (Chrome/150) returns -32000 "Browser window not found" for
// the app's real, focused, on-screen window (confirmed live via CDP: the
// error is identical before and after actually activating the window, while
// documentVisibility correctly flips hidden -> visible). -32000 is treated
// like the unsupported-domain case: fall back to documentVisible, which
// stays a hard requirement below. See #256.
const windowNotFound = classifyNativeWindowError(new Error("window not found (-32000)"));
assert.equal(windowNotFound.status, "unsupported");
assert.equal(assessRendererVerification(baseRenderer, windowNotFound, exactPayload).pass, true);
assert.equal(
  classifyNativeWindowError(new Error("Method target window not found (-32000)")).status,
  "unsupported",
);
const windowNotFoundByCode = new Error("Browser window not found");
windowNotFoundByCode.cdpCode = -32000;
assert.equal(classifyNativeWindowError(windowNotFoundByCode).status, "unsupported");
assert.equal(
  assessRendererVerification(hiddenRenderer, windowNotFound, exactPayload).pass,
  false,
  "Even when Browser.getWindowForTarget is unusable (-32000), a hidden document must still fail verification.",
);

const unsupported = classifyNativeWindowError(new Error("'Browser.getWindowForTarget' wasn't found (-32601)"));
assert.equal(unsupported.status, "unsupported");
const unsupportedByCode = new Error("Protocol method unavailable");
unsupportedByCode.cdpCode = -32601;
assert.equal(classifyNativeWindowError(unsupportedByCode).status, "unsupported");
assert.equal(
  assessRendererVerification(baseRenderer, unsupported, exactPayload).pass,
  true,
  "A visible, laid-out ordinary route may use the strict DOM fallback.",
);

const settingsRenderer = {
  ...baseRenderer,
  scope: { level: "L0", baseState: "settings" },
  shell: null,
  sidebar: null,
  settings: { visible: true, width: 320, height: 40 },
};
assert.equal(assessRendererVerification(settingsRenderer, unsupported, exactPayload).pass, true);
assert.equal(
  assessRendererVerification({ ...settingsRenderer, settings: null }, unsupported, exactPayload).pass,
  false,
  "Settings L0 must expose a visible settings control.",
);

const incompleteHomeL0 = {
  ...baseRenderer,
  scope: {
    level: "L0",
    baseState: "home",
    missingL1: ["left-panel"],
  },
  shell: null,
  sidebar: null,
  homePresent: true,
  homeRoute: true,
  genericMain: { visible: true, width: 900, height: 640 },
  hero: { visible: true, width: 800, height: 260 },
};
assert.equal(
  assessRendererVerification(incompleteHomeL0, unsupported, exactPayload).pass,
  false,
  "Home may not verify at L0 while required shell anchors are missing.",
);

const arbitraryL0 = {
  ...baseRenderer,
  scope: { level: "L0", baseState: "thread" },
  shell: null,
  sidebar: null,
};
assert.equal(
  assessRendererVerification(arbitraryL0, unsupported, exactPayload).pass,
  false,
  "L0 may not bypass ordinary route structure.",
);
assert.equal(
  assessRendererVerification({
    ...baseRenderer,
    scope: {
      level: "L0",
      baseState: "thread",
      missingL1: ["shell-main", "left-panel", "header-tint"],
    },
    shell: null,
    sidebar: null,
    genericMain: { visible: true, width: 900, height: 640 },
    genericInput: { visible: true, width: 620, height: 80 },
  }, unsupported, exactPayload).pass,
  false,
  "Generic app parts must not turn an L0 thread with missing shell/header anchors into visible success.",
);
assert.equal(
  assessRendererVerification({
    ...baseRenderer,
    shell: null,
    sidebar: null,
    genericMain: { visible: true, width: 900, height: 640 },
    genericInput: { visible: true, width: 620, height: 80 },
  }, unsupported, exactPayload).pass,
  true,
  "A complete L1 scope may verify through registered generic app parts.",
);
assert.equal(
  assessRendererVerification(
    { ...baseRenderer, viewport: { width: 1, height: 1 } },
    unsupported,
    exactPayload,
  ).pass,
  false,
);
assert.equal(
  assessRendererVerification(
    { ...baseRenderer, revision: "wrong-revision" },
    unsupported,
    exactPayload,
  ).pass,
  false,
  "Window readiness must never weaken exact payload verification.",
);

assert.match(
  commonSource,
  /\/usr\/bin\/open -na "\$CODEX_BUNDLE" --args[\s\\]*\n[\s\\]*--remote-debugging-address=127\.0\.0\.1/,
  "The first launch must retain a new CDP-enabled app instance.",
);
assert.match(
  startSource,
  /activate_codex_window\(\)\s*\{\s*run_codex_in_verified_environment \/usr\/bin\/open -a "\$CODEX_BUNDLE"[^\n]*\n\}/,
  "Window activation must use the exact bundle without starting another instance.",
);

// Windows runs the isolated shell fixture only through an explicitly selected
// Bash, so an unrelated WSL installation is never launched implicitly.
if (process.platform !== "win32" || process.env.DREAMSKIN_TEST_BASH) {
const bash = process.env.DREAMSKIN_TEST_BASH || "/bin/bash";
const shellPath = value => value.replaceAll("\\", "/");
const stopFixtureWatcher = pid => {
  if (Number.isSafeInteger(pid) && pid > 1) spawnSync(bash, ["-c", '/bin/kill -TERM "$1" 2>/dev/null || true', "fixture", String(pid)], { timeout: 5000 });
};
const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "dreamskin-window-ready-test."));
let watcherPid = null;
try {
  const scriptsDir = path.join(fixtureRoot, "scripts");
  await fs.mkdir(scriptsDir);
  const openMock = path.join(fixtureRoot, "open-mock.sh");
  const nodeMock = path.join(fixtureRoot, "node-mock.sh");
  const copiedStart = path.join(scriptsDir, "start-dream-skin-macos.sh");
  const mockCommon = path.join(scriptsDir, "common-macos.sh");
  await fs.writeFile(path.join(scriptsDir, "theme-switch-lock-macos.sh"), (await fs.readFile(path.join(macosRoot, "scripts", "theme-switch-lock-macos.sh"), "utf8")).replaceAll("\r\n", "\n"));

  await fs.writeFile(openMock, `#!/bin/bash
set -euo pipefail
{
  /usr/bin/printf 'argc=%s' "$#"
  for argument in "$@"; do /usr/bin/printf '|%s' "$argument"; done
  /usr/bin/printf '\\n'
} >> "$OPEN_LOG"
`, { mode: 0o700 });
  await fs.writeFile(nodeMock, `#!/bin/bash
set -euo pipefail
case " $* " in
  *" --verify "*|*" --once "*)
    [ -f "$FIXTURE_ROOT/state/.theme-switch.lock/owner" ] || exit 91
    /usr/bin/printf 'verify-locked\\n' >> "$LOCK_LOG"
    case " $* " in
      *" --once "*)
        /usr/bin/printf 'once\\n' >> "$NODE_LOG"
        if [ "\${WAIT_ONCE:-0}" = 1 ]; then
          /usr/bin/printf 'ready\\n' > "$ONCE_READY"
          while [ ! -f "$ONCE_RELEASE" ]; do /bin/sleep 0.02; done
        fi
        ;;
    esac
    count=0
    [ ! -f "$VERIFY_COUNT" ] || count="$(/bin/cat "$VERIFY_COUNT")"
    count=$((count + 1))
    /usr/bin/printf '%s\\n' "$count" > "$VERIFY_COUNT"
    [ "\${VERIFY_ALWAYS_FAIL:-0}" != "1" ] || exit 2
    [ "$count" -gt 1 ] || exit 2
    ;;
  *" --watch "*)
    [ ! -d "$FIXTURE_ROOT/state/.theme-switch.lock" ] || exit 92
    /usr/bin/printf 'foreground-unlocked\\n' >> "$LOCK_LOG"
    ;;
esac
exit 0
`, { mode: 0o700 });
  await fs.writeFile(mockCommon, `#!/bin/bash
SCRIPT_DIR="$FIXTURE_ROOT/scripts"
CODEX_BUNDLE="/Applications/ChatGPT.app"
SKIN_VERSION="test-version"
STATE_ROOT="$FIXTURE_ROOT/state"
STATE_PATH="$STATE_ROOT/state.json"
START_ERROR_LOG="$FIXTURE_ROOT/start-error.log"
APP_LOG="$FIXTURE_ROOT/app.log"
APP_ERROR_LOG="$FIXTURE_ROOT/app-error.log"
INJECTOR_ERROR_LOG="$FIXTURE_ROOT/injector-error.log"
OPERATION_STATE_PATH="$STATE_ROOT/operation.plist"
OPERATION_ACK_PATH="$STATE_ROOT/operation-ack.json"
THEME_DIR="$FIXTURE_ROOT/theme"
INJECTOR="$FIXTURE_ROOT/injector.mjs"
NODE="$NODE_MOCK"
CONFIG_PATH="$FIXTURE_ROOT/config.toml"
PROJECT_ROOT="$FIXTURE_ROOT"
INSTALL_ROOT="$FIXTURE_ROOT"
CODEX_VERSION="test-codex"
NODE_VERSION="test-node"
dreamskin_text() { /usr/bin/printf '%s\\n' "$1"; }
fail() { /usr/bin/printf '%s\\n' "$*" >&2; exit 1; }
assert_codex_user_environment() { return 0; }
assert_codex_process_environment() { return 0; }
run_codex_in_verified_environment() { "$@"; }
ensure_state_root() { /bin/mkdir -p "$STATE_ROOT" "$THEME_DIR"; }
new_operation_token() { /usr/bin/printf '123:1234567890123:1\\n'; }
operation_token_is_valid() { [[ "$1" =~ ^[0-9]+:[0-9]+:[0-9]+$ ]]; }
write_operation_state() {
  [ -f "$STATE_ROOT/.theme-switch.lock/owner" ] || exit 93
  /usr/bin/printf '%s\\n' "$1" >> "$LOCK_LOG"
}
finish_client_operation() { return 0; }
discover_codex_app() { return 0; }
require_signed_node_runtime() { return 0; }
require_macos_runtime() { return 0; }
seed_bundled_presets() { return 0; }
state_field() { [ "$1" = session ] && /usr/bin/printf 'applying\\n'; }
verified_cdp_endpoint() { return 1; }
verify_macos_app_signature() { [ "\${START_SCENARIO:-}" != early-failure ] || fail "fixture early failure"; }
codex_is_running() { [ "\${START_SCENARIO:-}" = cancel ]; }
quit_codex_for_restart() { return 20; }
notify_user() { return 0; }
stop_codex() { return 0; }
stop_recorded_injector() {
  [ -f "$WATCHER_PID_FILE" ] || return 1
  pid="$(/bin/cat "$WATCHER_PID_FILE")"
  /bin/kill -TERM "$pid" 2>/dev/null || true
  /usr/bin/printf 'stopped:%s\\n' "$pid" >> "$STOP_MARKER"
}
sync_appearance_pin() { return 0; }
select_available_port() { /usr/bin/printf '%s\\n' "$1"; }
launch_codex_with_cdp() { /usr/bin/printf '%s\\n' "$1" > "$LAUNCH_LOG"; }
launch_injector_daemon() {
  /bin/sleep 60 </dev/null >/dev/null 2>&1 &
  pid="$!"
  /usr/bin/printf '%s\\n' "$pid" > "$WATCHER_PID_FILE"
  /usr/bin/printf '%s\\n' "$pid"
}
wait_for_cdp() { return 0; }
process_started_at() { /usr/bin/printf 'test-start-time\\n'; }
codex_main_pids() { /usr/bin/printf '4242\\n'; }
write_state() { /usr/bin/printf '{"session":"applying","sentinel":"fixture"}\\n' > "$STATE_PATH"; }
mark_state_stale() { /usr/bin/printf 'stale\\n' > "$STALE_MARKER"; }
mark_state_active() { /usr/bin/printf 'active\\n' > "$ACTIVE_MARKER"; }
`, { mode: 0o700 });
  await fs.writeFile(path.join(scriptsDir, "pause-dream-skin-macos.sh"), `#!/bin/bash
set -euo pipefail
. "$(dirname "$0")/common-macos.sh"
. "$SCRIPT_DIR/theme-switch-lock-macos.sh"
[ "$1" = --port ] && [ "$3" = --lock-token ] || exit 94
assert_inherited_theme_switch_lock "$4" "$PPID"
/usr/bin/printf 'pause-inherited\\n' >> "$LOCK_LOG"
`, { mode: 0o700 });

  const transformedStart = startSource.replaceAll("\r\n", "\n").replaceAll("/usr/bin/open", `"${shellPath(openMock)}"`);
  await fs.writeFile(copiedStart, transformedStart, { mode: 0o700 });
  await fs.writeFile(path.join(fixtureRoot, "config.toml"), "# isolated installer fixture\n");
  const copiedInstall = path.join(scriptsDir, "install-dream-skin-macos.sh");
  await fs.writeFile(copiedInstall, (await fs.readFile(path.join(macosRoot, "scripts", "install-dream-skin-macos.sh"), "utf8")).replaceAll("\r\n", "\n"), { mode: 0o700 });

  const environment = {
    ...process.env,
    ACTIVE_MARKER: path.join(fixtureRoot, "active"),
    FIXTURE_ROOT: fixtureRoot,
    LAUNCH_LOG: path.join(fixtureRoot, "launch.log"),
    NODE_LOG: path.join(fixtureRoot, "node.log"),
    NODE_MOCK: nodeMock,
    OPEN_LOG: path.join(fixtureRoot, "open.log"),
    STALE_MARKER: path.join(fixtureRoot, "stale"),
    STOP_MARKER: path.join(fixtureRoot, "stopped"),
    VERIFY_COUNT: path.join(fixtureRoot, "verify-count"),
    WATCHER_PID_FILE: path.join(fixtureRoot, "watcher.pid"),
    LOCK_LOG: path.join(fixtureRoot, "lock.log"),
    ONCE_READY: path.join(fixtureRoot, "once-ready"),
    ONCE_RELEASE: path.join(fixtureRoot, "once-release"),
  };
  for (const name of ["ACTIVE_MARKER", "FIXTURE_ROOT", "LAUNCH_LOG", "NODE_LOG", "NODE_MOCK", "OPEN_LOG", "STALE_MARKER", "STOP_MARKER", "VERIFY_COUNT", "WATCHER_PID_FILE", "LOCK_LOG", "ONCE_READY", "ONCE_RELEASE"]) {
    environment[name] = shellPath(environment[name]);
  }
  const run = spawnSync(bash, [shellPath(copiedStart)], {
    cwd: fixtureRoot,
    encoding: "utf8",
    env: environment,
    timeout: 10000,
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const openCalls = (await fs.readFile(environment.OPEN_LOG, "utf8")).trim().split("\n");
  assert.deepEqual(openCalls, [
    "argc=2|-a|/Applications/ChatGPT.app",
    "argc=2|-a|/Applications/ChatGPT.app",
  ]);
  assert.equal(await fs.readFile(environment.VERIFY_COUNT, "utf8"), "2\n");
  assert.equal(await fs.readFile(environment.NODE_LOG, "utf8"), "once\n");
  assert.equal(await fs.readFile(environment.ACTIVE_MARKER, "utf8"), "active\n");
  assert.equal(await fs.readFile(environment.LOCK_LOG, "utf8"), "applying\nverify-locked\nverify-locked\nsuccess\n");
  await assert.rejects(fs.stat(path.join(fixtureRoot, "state", ".theme-switch.lock")), { code: "ENOENT" });
  watcherPid = Number((await fs.readFile(environment.WATCHER_PID_FILE, "utf8")).trim());
  stopFixtureWatcher(watcherPid);
  watcherPid = null;

  await Promise.all([
    environment.ACTIVE_MARKER,
    environment.NODE_LOG,
    environment.OPEN_LOG,
    environment.STALE_MARKER,
    environment.STOP_MARKER,
    environment.VERIFY_COUNT,
    environment.WATCHER_PID_FILE,
    environment.LOCK_LOG,
  ].map((file) => fs.rm(file, { force: true })));
  await fs.rm(path.join(fixtureRoot, "state"), { recursive: true, force: true });

  const failedRun = spawnSync(bash, [shellPath(copiedStart)], {
    cwd: fixtureRoot,
    encoding: "utf8",
    env: { ...environment, VERIFY_ALWAYS_FAIL: "1" },
    timeout: 10000,
  });
  assert.notEqual(failedRun.status, 0, `${failedRun.stdout}\n${failedRun.stderr}`);
  const failedOpenCalls = (await fs.readFile(environment.OPEN_LOG, "utf8")).trim().split("\n");
  assert.deepEqual(failedOpenCalls, [
    "argc=2|-a|/Applications/ChatGPT.app",
    "argc=2|-a|/Applications/ChatGPT.app",
  ]);
  assert.equal(await fs.readFile(environment.VERIFY_COUNT, "utf8"), "2\n");
  assert.equal(await fs.readFile(environment.NODE_LOG, "utf8"), "once\n");
  await assert.rejects(fs.stat(environment.ACTIVE_MARKER), { code: "ENOENT" });
  assert.equal(await fs.readFile(environment.STALE_MARKER, "utf8"), "stale\n");
  assert.match(await fs.readFile(environment.STOP_MARKER, "utf8"), /^stopped:\d+\n$/);
  assert.equal(await fs.readFile(environment.LOCK_LOG, "utf8"), "applying\nverify-locked\nverify-locked\npause-inherited\nfailed\n");
  await assert.rejects(fs.stat(path.join(fixtureRoot, "state", ".theme-switch.lock")), { code: "ENOENT" });
  watcherPid = Number((await fs.readFile(environment.WATCHER_PID_FILE, "utf8")).trim());

  const resetFixture = async () => {
    try {
      const pid = Number((await fs.readFile(environment.WATCHER_PID_FILE, "utf8")).trim());
      stopFixtureWatcher(pid);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    watcherPid = null;
    await Promise.all([
      environment.ACTIVE_MARKER, environment.NODE_LOG, environment.OPEN_LOG, environment.STALE_MARKER,
      environment.STOP_MARKER, environment.VERIFY_COUNT, environment.WATCHER_PID_FILE, environment.LOCK_LOG,
      environment.ONCE_READY, environment.ONCE_RELEASE,
    ].map(file => fs.rm(file, { force: true })));
    await fs.rm(path.join(fixtureRoot, "state"), { recursive: true, force: true });
  };
  const startWith = (args = [], extra = {}) => spawnSync(bash, [shellPath(copiedStart), ...args], {
    cwd: fixtureRoot, encoding: "utf8", env: { ...environment, ...extra }, timeout: 10000,
  });
  const assertUnlocked = () => assert.rejects(fs.stat(path.join(fixtureRoot, "state", ".theme-switch.lock")), { code: "ENOENT" });

  for (const [scenario, args, code, log] of [
    ["early-failure", [], 1, "applying\nfailed\n"],
    ["cancel", ["--restart-existing"], 20, "applying\ncancelled\n"],
    ["foreground", ["--foreground-injector"], 0, "foreground-unlocked\n"],
  ]) {
    await resetFixture();
    const result = startWith(args, { START_SCENARIO: scenario });
    assert.equal(result.status, code, `${scenario}: ${result.stdout}\n${result.stderr}`);
    assert.equal(await fs.readFile(environment.LOCK_LOG, "utf8"), log);
    await assertUnlocked();
  }

  // Exercise the real inherited-lock helper and real child start script. The
  // installer adds a second shell between the owner and start, so PPID alone
  // cannot stand in for its explicitly supplied transaction owner.
  for (const scenario of ["inherited-success", "inherited-failure", "inherited-invalid-owner", "installer-inherited"]) {
    await resetFixture();
    await fs.mkdir(path.join(fixtureRoot, "theme"), { recursive: true });
    await fs.writeFile(path.join(fixtureRoot, "theme", "theme.json"), '{"id":"fixture"}\n');
    const script = scenario === "installer-inherited" ? copiedInstall : copiedStart;
    const wrapped = `
set -euo pipefail
. "$FIXTURE_ROOT/scripts/common-macos.sh"
. "$SCRIPT_DIR/theme-switch-lock-macos.sh"
token="$(new_operation_token)"
acquire_theme_switch_lock "$token"
trap release_theme_switch_lock EXIT
case "$SCENARIO" in
  installer-inherited) args=(--in-place --manager-lock "$token" --manager-lock-owner "$$") ;;
  inherited-invalid-owner) args=(--lock-token "$token" --lock-owner 1) ;;
  *) args=(--lock-token "$token" --lock-owner "$$" --caller-clears-failure) ;;
esac
code=0
/bin/bash "$1" "\${args[@]}" || code=$?
assert_inherited_theme_switch_lock "$token" "$$"
/usr/bin/printf 'parent-retained:%s\\n' "$code" >> "$LOCK_LOG"
exit "$code"
`;
    const result = spawnSync(bash, ["-c", wrapped, "fixture", shellPath(script)], {
      cwd: fixtureRoot, encoding: "utf8", timeout: 10000,
      env: { ...environment, SCENARIO: scenario, ...(scenario === "inherited-failure" ? { VERIFY_ALWAYS_FAIL: "1" } : {}) },
    });
    const expectedCode = ["inherited-failure", "inherited-invalid-owner"].includes(scenario) ? 1 : 0;
    assert.equal(result.status, expectedCode, `${scenario}: ${result.stdout}\n${result.stderr}`);
    const log = await fs.readFile(environment.LOCK_LOG, "utf8");
    assert.ok(log.endsWith(`parent-retained:${expectedCode}\n`), `${scenario}: ${log}`);
    assert.equal(log.includes("pause-inherited"), false, "An inherited start must leave parent-owned failure cleanup to its caller.");
    if (expectedCode === 0) assert.ok(log.includes("verify-locked\nverify-locked\nsuccess\n"));
    await assertUnlocked();
  }

  await resetFixture();
  const child = spawn(bash, [shellPath(copiedStart)], {
    cwd: fixtureRoot, env: { ...environment, WAIT_ONCE: "1", VERIFY_ALWAYS_FAIL: "1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let childOutput = "";
  child.stdout.on("data", bytes => { childOutput += bytes; });
  child.stderr.on("data", bytes => { childOutput += bytes; });
  const childExit = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  try {
    const deadline = Date.now() + 5000;
    while (true) {
      try { await fs.stat(environment.ONCE_READY); break; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      assert.ok(Date.now() < deadline, `The old one-shot must reach its pending verification: ${childOutput}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const stateBefore = await fs.readFile(path.join(fixtureRoot, "state", "state.json"));
    const operationsBefore = await fs.readFile(environment.LOCK_LOG, "utf8");
    const refusedStart = startWith();
    assert.equal(refusedStart.status, 1, `${refusedStart.stdout}\n${refusedStart.stderr}`);
    assert.match(refusedStart.stderr, /Another theme switch is still running/);
    assert.deepEqual(await fs.readFile(path.join(fixtureRoot, "state", "state.json")), stateBefore, "A refused start must preserve the owning start's state bytes.");
    await assert.rejects(fs.stat(environment.STALE_MARKER), { code: "ENOENT" });
    assert.equal(await fs.readFile(environment.LOCK_LOG, "utf8"), operationsBefore, "A refused start cannot publish a failed operation for the owner.");
    const competing = spawnSync(bash, ["-c", `
set -euo pipefail
. "$FIXTURE_ROOT/scripts/common-macos.sh"
. "$SCRIPT_DIR/theme-switch-lock-macos.sh"
acquire_theme_switch_lock "456:1234567890123:2"
trap release_theme_switch_lock EXIT
/usr/bin/printf 'new-publication\\n' > "$FIXTURE_ROOT/published"
`, "fixture"], { cwd: fixtureRoot, encoding: "utf8", env: environment, timeout: 5000 });
    assert.equal(competing.status, 1, `${competing.stdout}\n${competing.stderr}`);
    assert.match(competing.stderr, /Another theme switch is still running/);
    await assert.rejects(fs.stat(path.join(fixtureRoot, "published")), { code: "ENOENT" });
  } finally {
    await fs.writeFile(environment.ONCE_RELEASE, "release\n");
    assert.equal(await childExit, 1, childOutput);
  }
  assert.equal(await fs.readFile(environment.LOCK_LOG, "utf8"), "applying\nverify-locked\nverify-locked\npause-inherited\nfailed\n");
  await assertUnlocked();
  await resetFixture();
} finally {
  stopFixtureWatcher(watcherPid);
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}
}

console.log("PASS: native-window readiness commits active only after visible verification.");
