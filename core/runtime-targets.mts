import path from "node:path";
import os from "node:os";
import { ContractError } from "../contracts/manager.mjs";
import { MAX_CONFIG_BYTES, optionalBytes, sha256 } from "./local-files.mjs";
import { readAdapter } from "../platforms/factory.mjs";
import { themeListStamp } from "./theme-model.mjs";
import type { LocalTheme } from "./ports/platform.mjs";

const defaults = new Map<string, { local: LocalTheme; stamp: string }>();
// Other clients retain their explicit default-theme action. Codex runtime
// reset uses removal and never calls this resolver.
export async function defaultRuntimeTheme(applicationRoot: string, observe = false) {
  const cacheSelection = observe && process.platform === "win32";
  const cached = cacheSelection ? defaults.get(applicationRoot) : null;
  if (cached && await themeListStamp(cached.local).catch(() => null) === cached.stamp) return cached.local;
  defaults.delete(applicationRoot);
  const adapter = readAdapter(applicationRoot);
  if (adapter.defaultTheme) return adapter.defaultTheme();
  const id = process.platform === "win32" ? "preset-paper-light" : "preset-gothic-void-crusade";
  const themes = (await adapter.inventory()).themes;
  const local = themes.find(theme => theme.ref.source === "preset" && theme.ref.id === id) ??
    (process.platform === "darwin" ? themes.find(theme => theme.ref.id === "gothic-void-crusade") : null) ?? null;
  if (cacheSelection && local) {
    if (defaults.size >= 4) defaults.delete(defaults.keys().next().value!);
    defaults.set(applicationRoot, { local, stamp: await themeListStamp(local) });
  }
  return local;
}
export async function runtimeTargets(_applicationRoot: string, state: string, observe = false) {
  const appearance = await appearanceState(state).catch(error => {
    if (!observe) throw error;
    return { appearanceRevision: sha256([]), restoreAvailable: false, nativeAppearance: undefined };
  });
  return { defaultTheme: null, defaultRevision: null, ...appearance };
}
export async function appearanceState(state: string) {
  const codexHome = process.platform === "darwin" ? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex") : path.join(os.homedir(), ".codex");
  if (!path.isAbsolute(codexHome)) throw new ContractError("RUNTIME_UNAVAILABLE", "CODEX_HOME must be an absolute profile directory.");
  const config = path.join(codexHome, "config.toml");
  const backup = path.join(state, process.platform === "win32" ? "config.before-dream-skin.toml" : "theme-backup.json");
  const files = [config, backup, ...(process.platform === "win32" ? [backup + ".appearance.json", backup + ".startup-appearance.json"] : [])];
  const bytes = await Promise.all(files.map(file => optionalBytes(file, file === config ? path.dirname(config) : state, MAX_CONFIG_BYTES, 0)));
  return { appearanceRevision: sha256([Buffer.from(JSON.stringify(bytes.map(value => value !== null))), ...bytes.map(value => value ?? new Uint8Array())]),
    restoreAvailable: bytes[0] !== null && bytes[1] !== null,
    nativeAppearance: bytes[0] ? nativeAppearance(bytes[0]) : undefined };
}

// Read only the desktop scalar from the already captured config. Like the native
// config editors, track strings/comments and array depth before recognizing tables.
function nativeAppearance(bytes: Uint8Array): "light" | "dark" | undefined {
  let desktop = false, arrayDepth = 0, multiline: string | null = null;
  let appearance: "light" | "dark" | undefined;
  for (const line of Buffer.from(bytes).toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const continued = multiline !== null || arrayDepth > 0;
    let structure = "", quote: string | null = null;
    for (let index = 0; index < line.length; index++) {
      const character = line[index];
      if (multiline) {
        if (multiline === '"""' && character === "\\") { index++; continue; }
        if (line.startsWith(multiline, index)) { index += 2; multiline = null; }
        continue;
      }
      if (quote) {
        if (quote === '"' && character === "\\") { index++; continue; }
        if (character === quote) quote = null;
        continue;
      }
      if (character === "#") break;
      if (character === '"' || character === "'") {
        if (line.startsWith(character.repeat(3), index)) { multiline = character.repeat(3); index += 2; }
        else quote = character;
      } else structure += character;
    }
    if (!continued && structure.trimStart().startsWith("[")) {
      desktop = /^[\t ]*\[[\t ]*(?:desktop|"desktop"|'desktop')[\t ]*\][\t ]*(?:#.*)?$/.test(line);
      continue;
    }
    if (!continued && desktop) {
      const setting = /^[\t ]*(?:appearanceTheme|"appearanceTheme"|'appearanceTheme')[\t ]*=[\t ]*(["'])(light|dark)\1[\t ]*(?:#.*)?$/.exec(line);
      if (setting) appearance = setting[2] as "light" | "dark";
    }
    for (const character of structure) {
      if (character === "[") arrayDepth++;
      else if (character === "]") arrayDepth--;
    }
  }
  return appearance;
}
