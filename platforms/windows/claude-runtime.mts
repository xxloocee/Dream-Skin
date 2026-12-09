import { execFile } from "node:child_process";
import path from "node:path";
import { dshProcess } from "./dsh-process.mjs";
import { ContractError } from "../../contracts/manager.mjs";
import { ElectronAppearanceRuntime, type Application, type Target, type TargetConfig } from "../electron-appearance.mjs";

// This command only inventories the registered MSIX and listeners owned by its main process.
const CLAUDE_INVENTORY = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$rows = @()
foreach ($package in @(Get-AppxPackage -Name 'Claude' | Where-Object { $_.Name -eq 'Claude' })) {
  $expected = Join-Path $package.InstallLocation 'app\Claude.exe'
  foreach ($entry in @(Get-CimInstance Win32_Process -Filter "Name = 'claude.exe'")) {
    if ($entry.ExecutablePath -and $entry.ExecutablePath -ieq $expected -and $entry.CommandLine -notmatch '--type=') {
      $listeners = @(Get-NetTCPConnection -State Listen -OwningProcess $entry.ProcessId -ErrorAction SilentlyContinue | ForEach-Object {
        [pscustomobject]@{ address = $_.LocalAddress; port = $_.LocalPort }
      })
      $rows += [pscustomobject]@{ pid = $entry.ProcessId; executable = $expected; listeners = $listeners }
    }
  }
}
ConvertTo-Json -InputObject @($rows) -Depth 5 -Compress
`;

async function inventory(target: TargetConfig, root: string): Promise<Application | null> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.win32.isAbsolute(systemRoot)) throw new ContractError("RUNTIME_UNAVAILABLE", "Windows system directory is unavailable.");
  const output = target.prefix !== "CLAUDE" ? JSON.stringify((await dshProcess(root, "inventory", undefined, 15000, target.prefix === "ANTIGRAVITY" ? "antigravity" : target.prefix === "DSH_NEXT" ? "dsh-next" : "dsh")).applications) : await new Promise<string>((resolve, reject) => {
    execFile(path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(CLAUDE_INVENTORY, "utf16le").toString("base64")],
      { encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 262144 }, (error, stdout) => {
        if (error) reject(new ContractError(error.killed ? "TIMEOUT" : "RUNTIME_UNAVAILABLE", `${target.label} process discovery did not complete.`, true));
        else resolve(stdout);
      });
  });
  let rows: Application[];
  try { rows = JSON.parse(output.trim()) as Application[]; }
  catch { throw new ContractError("RUNTIME_UNAVAILABLE", `${target.label} process inventory is invalid.`); }
  if (!Array.isArray(rows) || rows.length > 1) throw new ContractError("RUNTIME_UNAVAILABLE", `Expected one registered ${target.label} desktop main process.`);
  const app = rows[0];
  if (!app) return null;
  if (!Number.isSafeInteger(app.pid) || app.pid < 1 || typeof app.executable !== "string" || !path.win32.isAbsolute(app.executable) || !Array.isArray(app.listeners)) {
    throw new ContractError("RUNTIME_UNAVAILABLE", `${target.label} process inventory is invalid.`);
  }
  return app;
}

export class WindowsElectronRuntime extends ElectronAppearanceRuntime {
  constructor(root: string, target: Target) { super(root, target, "windows"); }
  protected inventory() { return inventory(this.config, this.root); }
  protected samePath(a: string, b: string) { return path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase(); }
}

export class WindowsClaudeRuntime extends WindowsElectronRuntime {
  constructor(root: string) { super(root, "claude"); }
}
