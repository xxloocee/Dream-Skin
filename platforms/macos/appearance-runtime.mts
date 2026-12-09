import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { ContractError } from "../../contracts/manager.mjs";
import { ElectronAppearanceRuntime, type Application, type Target } from "../electron-appearance.mjs";

const run = promisify(execFile);
const names = { claude: "Claude", dsh: "DeepSeek Harness", "dsh-next": "DSH NEXT", antigravity: "Antigravity" };

// NSWorkspace identifies the GUI process even when Electron starts workers
// using the same executable. A quit request is addressed to that exact instance.
const discover = `
ObjC.import("AppKit");
function run([name, quitPid, expectedLaunch]) {
  const ws = $.NSWorkspace.sharedWorkspace;
  const bundle = ObjC.unwrap(ws.fullPathForApplication(name));
  if (!bundle) {
    if (quitPid) throw Error("Application disappeared before quit request");
    return JSON.stringify({bundle:null, app:null});
  }
  const identifier = $.NSBundle.bundleWithPath(bundle).bundleIdentifier;
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(identifier);
  for (let i = 0; i < apps.count; i++) {
    const p = apps.objectAtIndex(i);
    if (ObjC.unwrap(p.bundleURL.path) !== bundle) continue;
    const app = {pid:p.processIdentifier, executable:ObjC.unwrap(p.executableURL.path),
      startTime:String(p.launchDate.timeIntervalSince1970)};
    if (quitPid && (String(app.pid) !== quitPid || app.startTime !== expectedLaunch || !p.terminate))
      throw Error("Application changed or declined to quit");
    return JSON.stringify({bundle,app});
  }
  if (quitPid) throw Error("Application exited before quit request");
  return JSON.stringify({bundle,app:null});
}`;

export class MacAppearanceRuntime extends ElectronAppearanceRuntime {
  constructor(root: string, target: Target) { super(root, target, "macos"); }
  protected override inspectorSocket(url: string): WebSocket {
    // Claude uses port 6665, which the browser-compatible Node WebSocket rejects.
    // The caller has already verified the loopback endpoint and its owning process.
    if (this.target !== "claude") return super.inspectorSocket(url);
    const Socket = createRequire(import.meta.url)("ws") as new (url: string) => WebSocket;
    return new Socket(url);
  }
  protected samePath(a: string, b: string) { return a === b; }

  private async discover(quit?: Application) {
    const args = ["-l", "JavaScript", "-e", discover, names[this.target]];
    if (quit) args.push(String(quit.pid), quit.startTime!);
    const { stdout } = await run("/usr/bin/osascript", args, { timeout: 4000 });
    return JSON.parse(stdout) as { bundle: string | null; app: Omit<Application, "listeners"> | null };
  }

  protected async inventory(): Promise<Application | null> {
    const { app } = await this.discover();
    if (!app) return null;
    let stdout: string;
    try {
      ({ stdout } = await run("/usr/sbin/lsof", ["-nP", "-a", "-p", String(app.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { timeout: 3000 }));
    } catch (error) {
      if ((error as { code?: number }).code !== 1) throw error;
      stdout = "";
    }
    const listeners = Array.from(stdout.matchAll(/^n(127\.0\.0\.1|\[::1\]):(\d+)$/gm),
      match => ({ address: match[1] === "[::1]" ? "::1" : "127.0.0.1", port: Number(match[2]) }));
    return { ...app, listeners };
  }

  async prepareApply(): Promise<boolean> {
    if (this.target === "claude") return false;
    const connection = await this.connect();
    if (!connection) return false;
    const previous = this.application;
    const { bundle, app } = await this.discover();
    if (!bundle) throw new ContractError("RUNTIME_UNAVAILABLE", `请先安装 ${names[this.target]}。`);
    if (app?.pid !== previous?.pid || app?.startTime !== previous?.startTime)
      throw new ContractError("RUNTIME_CHANGED", "目标应用的运行状态已改变，请重试。", true);
    if (previous) {
      await this.discover(previous);
      const deadline = Date.now() + 8000;
      while ((await this.discover()).app) {
        if (Date.now() >= deadline) throw new ContractError("TIMEOUT", "请保存工作并退出目标应用，再应用皮肤。", true);
        await delay(250);
      }
    }
    await run("/usr/bin/open", ["-a", bundle, "--args", "--inspect=127.0.0.1:0"], { timeout: 5000 });
    const deadline = Date.now() + 22000;
    do {
      const status = await this.inspect();
      if (status.connection === "connected" && status.renderer !== "unavailable") return true;
      await delay(350);
    } while (Date.now() < deadline);
    throw new ContractError("TIMEOUT", "目标应用已启动，但调试连接或换肤页面尚未就绪。", true);
  }
}
