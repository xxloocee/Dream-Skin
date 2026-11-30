import path from "node:path";
import { readdir, unlink } from "node:fs/promises";
import { ContractError, record } from "../contracts/manager.mjs";
import type { LocalTheme } from "./ports/platform.mjs";
import { jsonObject, optionalBytes, safePath } from "./local-files.mjs";
import { durableJson, privateDirectory, syncDirectory } from "./write-files.mjs";

export async function presetDeletion(state: string, id: string): Promise<Uint8Array | null> {
  const bytes = await optionalBytes(path.join(state, "deleted-presets", id), state, 16384);
  if (bytes && jsonObject(bytes).id !== id) throw new ContractError("RECOVERY_CHANGED", "The preset deletion marker changed.");
  return bytes;
}
export async function markPresetDeleted(state: string, id: string): Promise<void> {
  await deletePresets(state, [id]);
}
export async function deletePresets(state: string, ids: string[]): Promise<number> {
  const directory = path.join(state, "deleted-presets"); await privateDirectory(directory);
  const unique = [...new Set(ids)], deletedAt = new Date().toISOString();
  for (const id of unique) await durableJson(path.join(directory, id), state, { id, deletedAt });
  return unique.length;
}
export async function visiblePresets(state: string, themes: LocalTheme[]): Promise<LocalTheme[]> {
  const visible = await Promise.all(themes.map(async theme => theme.ref.source !== "preset" || !await presetDeletion(state, theme.ref.id)));
  return themes.filter((_, index) => visible[index]);
}
// The library worker holds the preset-marker lock for deletion and restoration,
// independently of runtime/theme-file transactions.
export async function restorePresets(state: string): Promise<number> {
  const directory = path.join(state, "deleted-presets");
  let entries;
  try { await safePath(directory, state); entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) { if (record(error) && error.code === "ENOENT") return 0; throw error; }
  let restored = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(entry.name)) continue;
    if (await presetDeletion(state, entry.name)) {
      await unlink(path.join(directory, entry.name)); restored++;
    }
  }
  if (restored) await syncDirectory(directory);
  return restored;
}
