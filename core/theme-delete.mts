import path from "node:path";
import { lstat, rename } from "node:fs/promises";
import { ContractError, failure, record } from "../contracts/manager.mjs";
import type { ThemeDeleteCommand } from "../contracts/manager.mjs";
import type { PlatformPort } from "./ports/platform.mjs";
import type { LibraryChallenge, LibraryOutcome } from "./ports/library.mjs";
import { assertTree, removeTree, treeSnapshot } from "./managed-tree.mjs";
import { fileBytes, jsonObject, sha256 } from "./local-files.mjs";
import { themeDetails } from "./theme-model.mjs";
import { canonicalJson } from "./theme-edit.mjs";
import { durableJson, privateDirectory, syncDirectory } from "./write-files.mjs";
import { LibraryTransactions } from "./library-transactions.mjs";
import type { LibraryTransaction } from "./library-transactions.mjs";
import { byteHash } from "./source-snapshots.mjs";
import { markPresetDeleted } from "./preset-deletions.mjs";

export async function prepareDeletion(journals: LibraryTransactions, adapter: PlatformPort, command: ThemeDeleteCommand) {
  const ref = command.params.theme;
  const inventory = await adapter.inventory();
  const local = inventory.themes.find(theme => theme.ref.source === ref.source && theme.ref.id === ref.id);
  if (!local) throw new ContractError("THEME_NOT_FOUND", "The theme is no longer available.");
  const details = await themeDetails(local); if (details.revision !== command.params.expectedRevision) throw new ContractError("THEME_CHANGED", "Refresh this theme before confirming deletion.");
  if (ref.source === "saved" && path.resolve(local.mediaRoot) !== path.join(journals.root("library"), ref.id)) throw new ContractError("THEME_INVALID", "The theme is outside the deletable library.");
  const deletion: NonNullable<LibraryTransaction["deletion"]> = { kind: ref.source === "preset" ? "marker" : "directory", originalName: ref.id, catalogHash: null, catalogAfter: null };
  const tree = ref.source === "preset" ? null : await treeSnapshot(local.mediaRoot);
  if (ref.source === "saved" && (await themeDetails(local)).revision !== details.revision) throw new ContractError("THEME_CHANGED", "The theme changed while preparing deletion.");
  const fingerprint = sha256([Buffer.from(canonicalJson({ ref, revision: details.revision, tree, deletion }))]);
  const challenge: LibraryChallenge = { fingerprint, theme: ref, revision: details.revision, reason: `删除“${details.name}”？`, copy: { kind: ref.source === "preset" ? "deletePreset" : "deleteSaved", subject: details.name },
    impact: ref.source === "preset" ? "此内置主题将从主题库中隐藏，素材和参数会保留；升级后仍保持隐藏。" : "自定义主题及其本地素材将永久删除，无法撤销。失败时可能需要完成隔离素材清理。" };
  return { local, tree, deletion, challenge };
}
export async function finishRemovalMetadata(journals: LibraryTransactions, value: LibraryTransaction): Promise<void> {
  if (!value.theme || !value.deletion) throw new ContractError("IO_ERROR", "Missing deletion provenance.");
  if (value.deletion.kind === "catalog") {
    const file = path.join(journals.root("presets"), "catalog.json"), bytes = await fileBytes(file, journals.root("presets"), 1024 * 1024);
    if (byteHash(bytes) === value.deletion.catalogHash) {
      const catalog = jsonObject(bytes);
      if (!Array.isArray(catalog.themes) || catalog.themes.some(item => !record(item))) throw new ContractError("RECOVERY_CHANGED", "The source preset catalog is invalid.");
      const entries = catalog.themes.filter(record), removed = entries.filter(item => "preset-" + String(item.id) === value.theme!.id);
      const expected = { ...catalog, themes: entries.filter(item => !removed.includes(item)) };
      if (removed.length !== 1 || removed[0]!.image !== value.deletion.originalName || entries.filter(item => item.image === value.deletion!.originalName).length !== 1 || canonicalJson(expected) !== canonicalJson(value.deletion.catalogAfter)) throw new ContractError("RECOVERY_CHANGED", "The catalog transaction must remove exactly its original theme and unique background.");
      await durableJson(file, journals.root("presets"), expected);
    }
    else if (canonicalJson(jsonObject(bytes)) !== canonicalJson(value.deletion.catalogAfter)) throw new ContractError("RECOVERY_CHANGED", "The preset catalog changed during deletion; manual resolution is required.");
  }
  if (value.deletion.kind === "marker" || journals.platform === "macos" && value.theme.source === "preset") await markPresetDeleted(journals.state, value.theme.id);
}
export async function deleteTheme(journals: LibraryTransactions, adapter: PlatformPort, command: ThemeDeleteCommand, fingerprint: string,
  recycle: (value: LibraryTransaction) => Promise<void>): Promise<LibraryOutcome> {
  let libraryChanged: boolean | null = false;
  try {
    if (command.params.theme.source === "preset") {
      const value = await journals.read(command.params.operationId); if (!value) throw new ContractError("IO_ERROR", "The deletion intent is missing.");
      value.theme = command.params.theme; value.tree = null;
      value.deletion = { kind: "marker", originalName: value.theme.id, catalogHash: null, catalogAfter: null };
      value.phase = "prepared"; await journals.write(value);
      // The platform writer lock covers this final preflight and the marker write.
      if ((await prepareDeletion(journals, adapter, command)).challenge.fingerprint !== fingerprint) throw new ContractError("THEME_CHANGED", "Deletion conditions changed after confirmation; request a new preview.");
      value.phase = "committing"; await journals.write(value); libraryChanged = null;
      await markPresetDeleted(journals.state, value.theme.id);
      libraryChanged = true; value.phase = "removed"; await journals.write(value);
      return { libraryChanged, resultTheme: value.theme, resultRevision: command.params.expectedRevision, deleted: true, cleanupPending: false, error: null };
    }
    const prepared = await prepareDeletion(journals, adapter, command);
    if (prepared.challenge.fingerprint !== fingerprint) throw new ContractError("THEME_CHANGED", "Deletion conditions changed after confirmation; request a new preview.");
    const value = await journals.read(command.params.operationId); if (!value) throw new ContractError("IO_ERROR", "The deletion intent is missing.");
    value.theme = command.params.theme; value.tree = prepared.tree; value.deletion = prepared.deletion;
    const location = journals.platform === "windows" && value.theme.source === "preset" ? "presets" : "state";
    value.stage = { location, name: ".manager-library-delete-" + command.params.operationId.split(":")[1] };
    value.phase = "prepared"; await journals.write(value); await privateDirectory(journals.root(location));
    const stage = journals.stage(value); try { await lstat(stage); throw new ContractError("OPERATION_CONFLICT", "The deletion isolation identity already exists."); }
    catch (error) { if (!record(error) || error.code !== "ENOENT") throw error; }
    // Recheck the entire source and protection context immediately before move.
    if ((await prepareDeletion(journals, adapter, command)).challenge.fingerprint !== fingerprint) throw new ContractError("THEME_CHANGED", "Deletion conditions changed before the move.");
    value.phase = "committing"; await journals.write(value); libraryChanged = null;
    await rename(prepared.local.mediaRoot, stage);
    libraryChanged = true; value.phase = "removed"; await journals.write(value); await syncDirectory(journals.root(location));
    await syncDirectory(path.dirname(prepared.local.mediaRoot === journals.root("presets") ? prepared.local.mediaPath : prepared.local.mediaRoot));
    await finishRemovalMetadata(journals, value); await assertTree(stage, value.tree!);
    let cleanupPending = false;
    try { if (value.theme.source === "preset") await recycle(value); else await removeTree(stage, value.tree!); }
    catch { cleanupPending = true; }
    return { libraryChanged, resultTheme: value.theme, resultRevision: command.params.expectedRevision, deleted: true, cleanupPending, error: null };
  } catch (error) {
    const response = failure(null, error); return { libraryChanged, resultTheme: libraryChanged === false ? null : command.params.theme, resultRevision: null,
      deleted: libraryChanged, cleanupPending: command.params.theme.source === "saved" && libraryChanged !== false, error: response.ok ? null : response.error };
  }
}
