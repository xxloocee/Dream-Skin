import { diagnosticMessage, errorMessage, joinMessages, uiMessage, UiMessageError, renderMessage } from "./ui-message";
import type { UiMessage } from "./ui-message";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ApplyRefresh, AppearanceMutationMethod, CommunityTheme, HelloResult, ManagerSnapshot, OperationSnapshot, RuntimeMethod, ThemeDetails, ThemeParameters, ThemePatch, ThemeRef, ThemeSummary } from "../../../contracts/manager.mjs";
import { BridgeError, ManagerClient, reconnectManager } from "./client";
import { importRefused, trackImport } from "./import-operations";
import { ThemeEditor } from "./ThemeEditor";
import { ImportPanel } from "./ImportPanel";
import { PackagePanel } from "./PackagePanel";
import { QuickImport } from "./QuickImport";
import { ConfirmationDialog } from "./ConfirmationDialog";
import { CommunityPanel } from "./CommunityPanel";
import type { CommunityActionRequest, CommunityDownloadUpdate } from "./CommunityPanel";
import { CommunityLibrary } from "./CommunityLibrary";
import { mergeCommunityCompatibility } from "./community-compatibility";
import { UpdatePanel } from "./UpdatePanel";
import { SystemPanel } from "./SystemPanel";
import { LanguageContext, copy } from "./desktop";
import { translateText } from "./ui-copy";
import { confirmationText } from "./confirmation-copy";
import type { DesktopInfo, DesktopIntent } from "../../../contracts/manager.mjs";
import { ThemeLibrary } from "./ThemeLibrary";
import { ThemeDetailsPanel } from "./ThemeDetailsPanel";
import { ApplicationTargets, applicationNames } from "./ApplicationTarget";
import type { ApplicationTarget } from "./ApplicationTarget";
import { AppearancePanel } from "./ClaudeAppearancePanel";
import { useAppearance } from "./useClaudeAppearance";
import { NativeAppearanceContext } from "./NativeAppearance";
import { LayoutGridIcon, CompassIcon, ImageIcon, SlidersIcon, PackageIcon, DownloadIcon, TrashIcon, SearchIcon, InfoIcon, XIcon, CheckIcon, RotateCcwIcon } from "./Icons";
import dreamSkinLogo from "../../../assets/branding/dream-skin.svg?raw";
import "./style.css";

type UiStyle = "cupertino" | "swiss" | "linear";
const uiStyleStorageKey = "dreamskin.manager.ui-style";
const UI_STYLES: readonly { id: UiStyle; label: string }[] = [
  { id: "cupertino", label: "流体毛玻璃" },
  { id: "swiss", label: "瑞士网格" },
  { id: "linear", label: "黑曜石微光" },
];

function readInitialUiStyle(): UiStyle {
  try {
    const saved = localStorage.getItem(uiStyleStorageKey);
    if (saved === "cupertino" || saved === "swiss" || saved === "linear") return saved;
  } catch { /* Restricted WebView storage falls back to Cupertino Zen. */ }
  return "cupertino";
}

const message = (error: unknown) => errorMessage(error, "操作失败，请稍后重试。");
const identity = (theme: ThemeSummary) => `${theme.ref.source}:${theme.ref.id}`;
const health = { healthy: "运行中", stopped: "未运行", stale: "需要重新连接", degraded: "需要重新连接", mismatch: "需要重新连接", unknown: "状态暂不可用" };
const renderer = { applied: "已核验显示", removed: "已核验移除", unknown: "尚未核验", unavailable: "无法核验" };
const pages = { console: "控制台", community: "社区主题库", import: "导入图片", settings: "主题设置" } as const;
type Page = keyof typeof pages;
const operationLabels: Record<OperationSnapshot["state"], string> = { queued: "已排队", running: "正在处理", awaitingConfirmation: "等待确认", succeeded: "已完成", failed: "操作未完成", cancelled: "已取消", indeterminate: "结果待核对" };
const pendingOperation = (value: OperationSnapshot | null) => !!value && ["queued", "running", "awaitingConfirmation"].includes(value.state);
const storageKey = "dreamskin.manager.operation";
interface BatchDeleteItem { key: string; ref: ThemeRef; revision: string; name: string }
interface BatchSummary {
  deleted: number;
  protectedCount: number;
  failed: number;
  notRun: number;
  stopped: boolean;
  cleanupPending: boolean;
  uncertain: boolean;
  notice: UiMessage | null;
  items: { key: string; name: string; detail: UiMessage }[];
  pendingId: string | null;
  pendingKey: string | null;
}
const deleteRefused = (error: unknown) => error instanceof BridgeError && ["THEME_PROTECTED", "THEME_NOT_FOUND"].includes(error.detail.code);
const operationTitles: Record<OperationSnapshot["method"], string> = {
  "skin.apply": "应用",
  "skin.pause": "暂停皮肤",
  "skin.resume": "继续当前皮肤",
  "skin.reset": "移除当前皮肤",
  "skin.restore": "恢复原始外观",
  "runtime.repair": "修复皮肤连接",
  "runtime.upgrade": "升级皮肤运行时",
  "themes.update": "保存修改",
  "themes.copy": "另存副本",
  "themes.create": "素材导入",
  "themes.importPackage": "主题包导入",
  "themes.delete": "删除主题",
  "library.recover": "库操作恢复",
};

async function readLibrary(client: ManagerClient) {
  const themes = new Map<string, ThemeSummary>(), warnings = new Set<string>(), cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.call("themes.list", { limit: 100, ...(cursor ? { cursor } : {}) });
    for (const theme of page.themes) themes.set(identity(theme), theme);
    for (const warning of page.warnings) warnings.add(warning.message);
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw new UiMessageError(uiMessage("主题库读取未完成，请刷新后重试。"));
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return { themes: [...themes.values()], warnings: [...warnings] };
}

function operationFeedback(operation: OperationSnapshot): UiMessage {
  if (operation.state === "awaitingConfirmation") return "";
  if (operation.effects.rollbackVerified) return joinMessages([uiMessage("应用未完成，已恢复此前外观。"), ...(operation.error ? [diagnosticMessage(operation.error)] : [])], " ");
  if (operation.state === "indeterminate") return joinMessages([uiMessage("结果暂不确定，请刷新状态后核对；不会重复执行。"), ...(operation.error ? [diagnosticMessage(operation.error)] : [])], " ");
  if (operation.error) return diagnosticMessage(operation.error);
  if (operation.state === "succeeded" && ["skin.apply", "skin.resume", "runtime.repair", "runtime.upgrade"].includes(operation.method) && operation.effects.rendererApplied !== true) {
    return uiMessage("操作已完成，请刷新确认当前外观。");
  }
  const text = uiMessage("{action}：{result}", { action: { key: operationTitles[operation.method] }, result: { key: operationLabels[operation.state] } });
  return operation.state === "succeeded" && operation.cleanupPending ? joinMessages([text, uiMessage("隔离素材清理未完成，请读取恢复记录。")], " ") : text;
}

function App() {
  const [uiStyle, setUiStyle] = useState<UiStyle>(readInitialUiStyle);
  useEffect(() => {
    document.documentElement.dataset.uiStyle = uiStyle;
    document.documentElement.style.colorScheme = uiStyle === "linear" ? "dark" : "light";
    try { localStorage.setItem(uiStyleStorageKey, uiStyle); } catch { /* Ignore storage quota/restriction errors. */ }
  }, [uiStyle]);

  const [desktopInfo, setDesktopInfo] = useState<DesktopInfo | null>(null), [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const [incomingLinks, setIncomingLinks] = useState<(DesktopIntent & { application: ApplicationTarget })[]>([]);
  const [communityRequest, setCommunityRequest] = useState<CommunityActionRequest | null>(null);
  const [communityDownload, setCommunityDownload] = useState<CommunityDownloadUpdate | null>(null);
  const consumeCommunityRequest = useCallback((id: string) => setCommunityRequest(previous => previous?.id === id ? null : previous), []);
  const onCommunityDownload = useCallback((version: string, downloaded: CommunityDownloadUpdate["downloaded"]) => setCommunityDownload({ version, downloaded }), []);
  const onMaintenanceBusy = useCallback((value: boolean) => setMaintenanceBusy(value), []);
  const onDesktopInfo = useCallback((value: DesktopInfo) => setDesktopInfo(value), []);
  const consumeLink = useCallback((id: string) => setIncomingLinks(previous => previous.filter(value => value.id !== id)), []);
  const language = desktopInfo?.resolvedLanguage ?? "zh-CN";
  const tr = (value: string, values?: Record<string, string | number>) => translateText(language, value, values);
  const msg = (value: UiMessage) => renderMessage(language, value);
  const t = (key: keyof typeof copy) => copy[key][language === "zh-CN" ? 0 : 1];

  const [updateBusy, setUpdateBusy] = useState(false), [updateAvailable, setUpdateAvailable] = useState(false);
  const onUpdateBusy = useCallback((value: boolean) => setUpdateBusy(value), []), onUpdateAvailable = useCallback((value: boolean) => setUpdateAvailable(value), []);
  const [client, setClient] = useState<ManagerClient | null>(null), [hello, setHello] = useState<HelloResult | null>(null);
  const [snapshot, setSnapshot] = useState<ManagerSnapshot | null>(null), [themes, setThemes] = useState<ThemeSummary[]>([]);
  const [details, setDetails] = useState<ThemeDetails | null>(null), [selected, setSelected] = useState("");
  const [activeSkin, setActiveSkin] = useState<ThemeDetails | null>(null), [activeRead, setActiveRead] = useState(0);
  const [application, setApplication] = useState<ApplicationTarget>("codex");
  const [importDirty, setImportDirty] = useState(false);
  const [importMode, setImportMode] = useState<"media" | "package">("media");
  const onImportDirty = useCallback((value: boolean) => setImportDirty(value), []);
  const [utility, setUtility] = useState<"updates" | "system" | null>(null), [updateCheck, setUpdateCheck] = useState(0);
  const utilityDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = utilityDialog.current;
    if (!dialog) return;
    if (utility && !dialog.open) dialog.showModal();
    else if (!utility && dialog.open) dialog.close();
  }, [utility]);

  const [quickImport, setQuickImport] = useState({ sequence: 0, packages: false });
  const [feedback, setFeedback] = useState<UiMessage>("");
  const [toastText, setToastText] = useState("");
  const onNotice = useCallback((value: UiMessage) => setFeedback(value), []);
  const [page, setPage] = useState<Page>("console"), [error, setError] = useState<UiMessage>("");
  const [settingsFilter, setSettingsFilter] = useState("");
  const [settingsSource, setSettingsSource] = useState<"all" | "preset" | "saved">("all");
  const focusPage = useRef(false);
  const [nativeSection, setNativeSection] = useState("none");

  useEffect(() => {
    if (!client || !hello?.capabilities.methods.includes("desktop.get")) return;
    let active = true, requesting = false;
    const refreshInfo = () => { void client.call("desktop.get", {}).then(value => { if (active) setDesktopInfo(value); }).catch(() => {}); };
    refreshInfo();
    const receive = async () => {
      if (!active || requesting || document.hidden) return;
      requesting = true;
      try {
        const value = await client.call("desktop.intents", {});
        if (!active) return;
        for (const intent of value.intents) {
          if (intent.link) setIncomingLinks(previous => [...previous.filter(item => item.id !== intent.id), { ...intent, application: applicationContext.current.application }].slice(-8));
          else { setPage(intent.page); setNativeSection(intent.section); }
        }
      } catch { /* A busy native dialog keeps its queued intents for a later read. */ }
      finally { requesting = false; }
    };
    void receive();
    const timer = window.setInterval(() => void receive(), 5000);
    const focus = () => { refreshInfo(); void receive(); };
    window.addEventListener("focus", focus);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener("focus", focus); };
  }, [client, hello]);

  useEffect(() => {
    document.documentElement.lang = language;
    document.title = `Dream Skin · ${t(page)}`;
    if (page === "settings" && nativeSection !== "none") {
      setUtility(nativeSection === "updates" ? "updates" : "system");
      if (nativeSection === "updates") setUpdateCheck(value => value + 1);
      setNativeSection("none");
    }
  }, [page, nativeSection, language]);

  function goPage(next: Page) {
    if (next === page) { document.getElementById(`page-${next}-title`)?.focus(); return; }
    focusPage.current = true;
    setPage(next);
  }
  useEffect(() => { if (focusPage.current) { focusPage.current = false; document.getElementById(`page-${page}-title`)?.focus(); } }, [page]);

  const [loading, setLoading] = useState(true);
  const [disconnected, setDisconnected] = useState(false);
  const [statusError, setStatusError] = useState<UiMessage>(""), [loadingDetails, setLoadingDetails] = useState(false);
  const [operation, setOperation] = useState<OperationSnapshot | null>(null), [operationId, setOperationId] = useState<string | null>(null);
  const [operationRead, setOperationRead] = useState(0);
  const [codexOperationBusy, setOperationBusy] = useState(false), [operationError, setOperationError] = useState<UiMessage>("");
  const [draftDirty, setDraftDirty] = useState(false);
  const [libraryNotice, setLibraryNotice] = useState<UiMessage>("");
  const [libraryRead, setLibraryRead] = useState(0);
  const [refreshingEditor, setRefreshingEditor] = useState<number | null>(null);
  const handledLibraryRead = useRef(0);
  const [importBusy, setImportBusy] = useState(false), [fileBusy, setFileBusy] = useState(false);
  const onDirty = useCallback((value: boolean) => setDraftDirty(value), []);

  const claude = useAppearance("claude", client, hello, details, onNotice);
  const dsh = useAppearance("dsh", client, hello, details, onNotice);
  const dshNext = useAppearance("dsh-next", client, hello, details, onNotice);
  const antigravity = useAppearance("antigravity", client, hello, details, onNotice);
  const appearances = { claude, dsh, "dsh-next": dshNext, antigravity };
  const appearance = appearances[application === "codex" ? "claude" : application];
  const appearanceTheme = appearance.theme;

  const [startupBusy, setStartupBusy] = useState({ codex: false, claude: false, dsh: false, "dsh-next": false, antigravity: false });
  const onCodexStartupBusy = useCallback((value: boolean) => setStartupBusy(previous => ({ ...previous, codex: value })), []);
  const onClaudeStartupBusy = useCallback((value: boolean) => setStartupBusy(previous => ({ ...previous, claude: value })), []);
  const onDshStartupBusy = useCallback((value: boolean) => setStartupBusy(previous => ({ ...previous, dsh: value })), []);
  const onDshNextStartupBusy = useCallback((value: boolean) => setStartupBusy(previous => ({ ...previous, "dsh-next": value })), []);
  const onAntigravityStartupBusy = useCallback((value: boolean) => setStartupBusy(previous => ({ ...previous, antigravity: value })), []);
  const appearanceStartupBusy = { claude: onClaudeStartupBusy, dsh: onDshStartupBusy, "dsh-next": onDshNextStartupBusy, antigravity: onAntigravityStartupBusy };

  const [batchMode, setBatchMode] = useState(false);
  const [batchSelected, setBatchSelected] = useState<Map<string, BatchDeleteItem>>(() => new Map());
  const [batchProposal, setBatchProposal] = useState<BatchDeleteItem[] | null>(null);
  const [batchRunning, setBatchRunning] = useState(false), [batchStopping, setBatchStopping] = useState(false);
  const [batchProgress, setBatchProgress] = useState<UiMessage | null>(null);
  const [batchSummary, setBatchSummary] = useState<BatchSummary | null>(null);
  const batchStop = useRef(false), batchActive = useRef(false);
  const [batchWaitingPrior, setBatchWaitingPrior] = useState(false);
  const batchOwnOpIds = useRef(new Set<string>());
  const [restoreBusy, setRestoreBusy] = useState(false);
  const restoringPresets = useRef(false);
  const [presetDeleteBusy, setPresetDeleteBusy] = useState(false);
  const deletingPresets = useRef(false);
  const batchSelectedKeys = useMemo(() => new Set(batchSelected.keys()), [batchSelected]);

  const batchBusy = batchRunning || batchProposal !== null;
  const codexBusy = codexOperationBusy || !operationError && pendingOperation(operation);
  const libraryOperationBusy = !operationError && pendingOperation(operation) && (operation!.method.startsWith("themes.") || operation!.method === "library.recover");
  const batchDeleteTargets = useMemo(() => [...batchSelected.values()], [batchSelected]);
  const batchDeleteUnsupported =
    (batchDeleteTargets.some(item => item.ref.source === "preset") && !hello?.capabilities.methods.includes("themes.deletePresets")) ||
    (batchDeleteTargets.some(item => item.ref.source === "saved") && !hello?.capabilities.methods.includes("themes.delete"));
  const operationBusy = (application === "codex" ? codexBusy : appearance.busy || application === "antigravity" && codexOperationBusy) || startupBusy[application];
  const sharedBusy = fileBusy || importBusy || updateBusy || maintenanceBusy || batchBusy || restoreBusy || presetDeleteBusy;
  const libraryBusy = sharedBusy || codexBusy;
  const onImportBusy = useCallback((value: boolean) => setImportBusy(value), []);
  const onImportOperation = useCallback((value: OperationSnapshot) => { sessionStorage.setItem(storageKey, value.id); setOperationError(""); setOperation(value); setOperationId(value.id); }, []);
  const onImportIntent = useCallback((id: string) => {
    const previous = applicationContext.current.operation;
    if (previous && previous.id !== id && pendingOperation(previous)) {
      sessionStorage.setItem(storageKey, previous.id);
      setOperationId(previous.id); setOperationRead(value => value + 1);
      return;
    }
    setOperationError(""); setOperation(previous => previous?.id === id ? previous : null); setOperationId(id);
  }, []);
  const onImported = useCallback(() => { setLibraryRead(value => value + 1); }, []);

  const codexRendererApplied = !!hello && !disconnected && !statusError &&
    snapshot?.desired.paused === false && snapshot.renderer.status === "applied" && !!snapshot.renderer.theme &&
    !!snapshot.engine.runtimeSessionId && snapshot.renderer.runtimeSessionId === snapshot.engine.runtimeSessionId;
  const codexApplied = codexRendererApplied && snapshot?.engine.health === "healthy";
  const currentlyAppliedRefs: ThemeRef[] = [];
  if (hello && !disconnected) {
    if (codexRendererApplied && snapshot?.renderer.theme) currentlyAppliedRefs.push(snapshot.renderer.theme);
    for (const ctrl of [claude, dsh, dshNext, antigravity]) {
      if (!ctrl.statusError && ctrl.snapshot?.connection === "connected" && !ctrl.snapshot.paused && ctrl.snapshot.renderer === "applied" && ctrl.snapshot.theme) {
        currentlyAppliedRefs.push(ctrl.snapshot.theme);
      }
    }
  }
  const isCurrentlyApplied = (ref: ThemeRef) => currentlyAppliedRefs.some(active => active.source === ref.source && active.id === ref.id);

  const mounted = useRef(true), connected = useRef(true);
  const applicationContext = useRef({ client, hello, snapshot, statusError, codexOperationBusy, operation, operationId, operationError, fileBusy, updateBusy, maintenanceBusy, batchBusy, restoreBusy, presetDeleteBusy, application, selected, currentlyAppliedRefs });
  applicationContext.current = { client, hello, snapshot, statusError, codexOperationBusy, operation, operationId, operationError, fileBusy, updateBusy, maintenanceBusy, batchBusy, restoreBusy, presetDeleteBusy, application, selected, currentlyAppliedRefs };
  const communityDelete = useRef<{ id: string; version: string } | null>(null);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const loadSequence = useRef(0), selectionSequence = useRef(0), loadingList = useRef(false);

  useEffect(() => {
    let value: ManagerClient;
    try { value = new ManagerClient(); } catch (error) { setError(message(error)); setDisconnected(true); setLoading(false); return; }
    let active = true;
    setClient(value);
    const disconnectedCleanup = value.onDisconnected(() => {
      connected.current = false;
      if (active) {
        setDisconnected(true);
        setHello(null);
        setSnapshot(null);
        setStatusError(uiMessage("管理器连接已关闭，请重新连接；已接受的操作不会自动重试。"));
      }
    });
    const events = value.onEvent(event => {
      if (!active) return;
      if (event.event === "status.changed") {
        setSnapshot(previous => !previous || previous.sequence <= event.snapshot.sequence ? event.snapshot : previous);
        setStatusError("");
      } else if (event.event === "status.invalidated") {
        setSnapshot(null);
        setStatusError(uiMessage("状态观察失败，请刷新后再操作。"));
      }
    });
    void value.hello().then(hello => { if (active && connected.current) setHello(hello); }).catch(error => { if (active) { setError(message(error)); setDisconnected(true); setLoading(false); } });
    let refreshing = false, subscribed = false;
    const refresh = async () => {
      if (refreshing || document.hidden) return;
      refreshing = true;
      try {
        const current = await value.call("status.get", {});
        if (active && connected.current) {
          setSnapshot(previous => !previous || previous.backendSessionId !== current.backendSessionId || previous.sequence <= current.sequence ? current : previous);
          setStatusError("");
        }
      } catch (error) { if (active) { setSnapshot(null); setStatusError(message(error)); } }
      finally { refreshing = false; }
    };
    void refresh();
    const timer = window.setInterval(() => { if (!subscribed) void refresh(); }, 15000);
    void value.hello().then(async hello => {
      if (active && hello.capabilities.methods.includes("events.subscribe")) {
        await value.call("events.subscribe", {});
        subscribed = true;
      }
    }).catch(() => { /* read-only refresh remains available */ });
    const visibility = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("focus", visibility);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("focus", visibility);
      disconnectedCleanup();
      events();
      value.close();
    };
  }, []);

  async function load(reset: boolean) {
    if (!client || loadingList.current) return;
    const sequence = ++loadSequence.current;
    loadingList.current = true; setLoading(true); setError("");
    const selection = selectionSequence.current, selectedTheme = details, target = application;
    try {
      const library = await readLibrary(client);
      if (sequence !== loadSequence.current || !mounted.current) return;
      setThemes(library.themes);
      if (library.warnings.length) setLibraryNotice(uiMessage("部分主题无法读取，请刷新主题库后重试。"));
      if (reset && selectedTheme) {
        try {
          const current = await client.call("themes.get", { theme: selectedTheme.ref });
          if (sequence === loadSequence.current && selection === selectionSequence.current && applicationContext.current.application === target) {
            setDetails(current);
            setThemes(previous => previous.some(theme => identity(theme) === identity(current)) ? previous : [...previous, current]);
            if (applicationContext.current.application !== "codex") appearances[applicationContext.current.application].refreshParameters();
          }
        } catch (error) {
          if (selection === selectionSequence.current && applicationContext.current.application === target) {
            if (error instanceof BridgeError && error.detail.code === "THEME_NOT_FOUND") { setSelected(""); setDetails(null); }
            else setError(message(error));
          }
        }
      }
    } catch (error) {
      if (sequence === loadSequence.current) {
        setError(message(error));
        if (error instanceof BridgeError && error.detail.code === "CATALOG_CHANGED") setThemes([]);
      }
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
      loadingList.current = false;
    }
  }

  useEffect(() => { if (hello && client) void load(true); }, [hello, client]);
  useEffect(() => {
    let current = true;
    setActiveSkin(null);
    if (client && hello?.capabilities.methods.includes("themes.active") && snapshot && !statusError) {
      void client.call("themes.active", {}).then(value => { if (current) setActiveSkin(value); }).catch(() => {});
    }
    return () => { current = false; };
  }, [client, hello, snapshot?.runtime?.activeRevision, activeRead, !!statusError, !!snapshot]);

  useEffect(() => {
    if ((page === "settings" || page === "console") && !selected && themes.length && !loading) {
      const active = application !== "codex" ? (!appearance.snapshot?.paused ? appearance.snapshot?.theme : null) : (snapshot?.desired.paused === false ? snapshot.desired.theme : null);
      const initial = themes.find(theme => theme.ref.source === active?.source && theme.ref.id === active?.id) ?? (page === "settings" ? themes[0] : undefined);
      if (initial) void choose(initial);
    }
  }, [page, selected, themes, loading, hello, operationBusy, fileBusy, importBusy, updateBusy, maintenanceBusy, operation, application, appearance.snapshot?.theme, appearance.snapshot?.paused, snapshot?.desired.theme?.source, snapshot?.desired.theme?.id, snapshot?.desired.paused]);

  useEffect(() => {
    if (!hello || !client || !hello.capabilities.methods.includes("operations.get")) return;
    try { const saved = sessionStorage.getItem(storageKey); if (saved) setOperationId(saved); }
    catch { setOperationError(uiMessage("无法恢复之前的操作记录；请先核对运行状态。")); }
  }, [hello, client]);

  useEffect(() => {
    if (!client || !hello || !operationId) return;
    let active = true, timer: number | undefined;
    const poll = async () => {
      try {
        const value = await client.call("operations.get", { operationId });
        if (!active || !connected.current) return;
        setOperation(previous => previous?.id === value.id && (!pendingOperation(previous) && pendingOperation(value) || previous.updatedAt > value.updatedAt) ? previous : value);
        setOperationError("");
        if (value.snapshot?.backendSessionId === hello.backendSessionId) {
          setSnapshot(previous => !previous || previous.backendSessionId !== value.snapshot!.backendSessionId || previous.sequence <= value.snapshot!.sequence ? value.snapshot : previous);
        }
        if (pendingOperation(value)) timer = window.setTimeout(() => void poll(), 1500);
      } catch (error) {
        if (!active) return;
        setOperationError(previous => previous || message(error));
      }
    };
    void poll();
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [client, hello, operationId, operationRead]);

  useEffect(() => {
    if (!client || !hello || !operationId) return;
    return client.onEvent(event => {
      if (event.event !== "operation.changed" || event.operation.id !== operationId) return;
      setOperation(event.operation); setOperationError("");
      const current = event.operation.snapshot;
      if (current?.backendSessionId === hello.backendSessionId) setSnapshot(previous => !previous || previous.sequence <= current.sequence ? current : previous);
    });
  }, [client, hello, operationId]);

  useEffect(() => {
    if (!operation || operation.method !== "skin.apply" || pendingOperation(operation) || typeof libraryNotice === "string" ||
        !["主题已保存，正在准备应用；启动或重启时仍须确认。", "主题已保存，正在刷新当前皮肤。"].includes(libraryNotice.key)) return;
    if (operation.state === "succeeded" && operation.effects.rendererApplied === true) {
      setLibraryNotice(uiMessage("主题已保存，并已核验应用。"));
    } else if (operation.state === "indeterminate") {
      setLibraryNotice(uiMessage("主题已保存。", undefined, {
        after: uiMessage("结果暂不确定，请刷新状态后核对；不会重复执行。", undefined, {
          before: " ", after: operation.error ? diagnosticMessage(operation.error) : "",
        }),
      }));
    } else {
      setLibraryNotice(uiMessage("主题已保存，后续应用未完成：", undefined, {
        after: operation.error ? diagnosticMessage(operation.error) : operationFeedback(operation),
      }));
    }
  }, [operation, libraryNotice]);

  async function submitOperation(id: string, submit: () => Promise<OperationSnapshot>) {
    const previous = applicationContext.current.operation, previousId = previous?.id ?? applicationContext.current.operationId;
    sessionStorage.setItem(storageKey, id); setOperationError(""); setOperationId(null); setOperation(null);
    let trackedId: string | null = id;
    let value: OperationSnapshot;
    try { value = await submit(); }
    catch (error) {
      // Only a refused initial submission proves the new identity was unused.
      // Keep uncertain submissions attached to their own receipt for inspection.
      if (importRefused(error) || deleteRefused(error)) {
        trackedId = previousId;
        const current = applicationContext.current.operation;
        setOperation(current?.id === previous?.id ? current : previous);
        if (previousId) sessionStorage.setItem(storageKey, previousId);
        else sessionStorage.removeItem(storageKey);
        setOperationRead(value => value + 1);
      }
      throw error;
    } finally { if (mounted.current) setOperationId(trackedId); }
    setOperation(value);
    return value;
  }

  async function startApply(theme: ThemeRef, revision: string, refresh?: ApplyRefresh) {
    const context = applicationContext.current, manager = context.client, session = context.hello;
    if (!mounted.current || !manager || !session || !connected.current) throw new UiMessageError(uiMessage("管理器连接已关闭，请重新连接；已接受的操作不会自动重试。"));
    const id = `${session.backendSessionId}:${crypto.randomUUID()}`;
    return submitOperation(id, () => manager.call("skin.apply", { operationId: id, theme, expectedRevision: revision, ...(refresh ? { refresh } : {}) }));
  }

  async function applyTarget(theme: ThemeRef, revision: string, target: ApplicationTarget, parameters?: ThemeParameters) {
    if (!mounted.current || !connected.current) throw new UiMessageError(uiMessage("管理器连接已关闭，请重新连接；已接受的操作不会自动重试。"));
    if (target !== "codex") {
      const result = await appearances[target].run(`${target}.apply`, { ref: theme, revision, ...(parameters ? { storedParameters: parameters } : {}) });
      if (result.state === "failed" || result.state === "indeterminate") throw new UiMessageError(result.error ? diagnosticMessage(result.error) : uiMessage("结果待核对"));
      return result;
    }
    return startApply(theme, revision);
  }

  async function applyImported(result: OperationSnapshot, target: ApplicationTarget, parameters: ThemeParameters, applyAfter: boolean) {
    try {
      if (target !== "codex") {
        if (!client || !result.resultTheme || !result.resultRevision) throw new UiMessageError(uiMessage("已保存主题或应用能力尚未确认，未继续应用。"));
        if (applyAfter) await applyTarget(result.resultTheme, result.resultRevision, target, parameters);
      } else if (applyAfter) await prepareImportedApply(result);
    } catch (error) {
      if (mounted.current) {
        if (target === "codex") setOperationError(uiMessage("主题已保存，后续应用未完成：", undefined, { after: message(error) }));
        setLibraryNotice(uiMessage("主题已保存，请核对应用结果；不会自动重试。"));
      }
      throw error;
    }
  }

  async function prepareImportedApply(result: OperationSnapshot) {
    const context = applicationContext.current, manager = context.client, session = context.hello;
    if (!mounted.current || !connected.current || !manager || !session || context.codexOperationBusy || context.batchBusy || context.restoreBusy) {
      throw new UiMessageError(uiMessage("请等待当前操作结束。"));
    }
    if (result.method !== "themes.create" || result.state !== "succeeded" || !result.resultTheme || !result.resultRevision || !session.capabilities.methods.includes("skin.apply")) {
      throw new UiMessageError(uiMessage("已保存主题或应用能力尚未确认，未继续应用。"));
    }
    setOperationBusy(true); setOperationError(""); setLibraryNotice(uiMessage("主题已保存，正在准备应用；启动或重启时仍须确认。"));
    try { await startApply(result.resultTheme, result.resultRevision); }
    catch (error) { if (mounted.current) setOperationError(uiMessage("主题已保存，应用提交未确认：", undefined, { after: message(error) })); throw error; }
    finally { if (mounted.current) setOperationBusy(false); }
  }

  async function apply() {
    if (!details) { setOperationError(uiMessage("选择主题")); return; }
    if (codexOperationBusy || batchBusy || restoreBusy) { setFeedback(uiMessage("请等待当前操作结束。")); return; }
    setOperationBusy(true); setOperationError("");
    try { await startApply(details.ref, details.revision); }
    catch (error) { setOperationError(message(error)); }
    finally { setOperationBusy(false); }
  }

  async function saveTheme(patch: ThemePatch, copyName: string | null, applyAfter: boolean) {
    if (!client || !hello || !connected.current) throw new UiMessageError(uiMessage("管理器连接已关闭，请重新连接；已接受的操作不会自动重试。"));
    if (!details) throw new UiMessageError(uiMessage("选择主题"));
    const source = details, selection = selectionSequence.current, target = application, id = `${hello.backendSessionId}:${crypto.randomUUID()}`;
    const { parameters, ...metadata } = patch;
    const libraryPatch = target === "antigravity" ? metadata : patch;
    const writesLibrary = copyName !== null || Object.keys(libraryPatch).length > 0;
    if (batchBusy || restoreBusy || (writesLibrary && codexOperationBusy)) throw new UiMessageError(uiMessage("请等待当前操作结束。"));
    if (writesLibrary) { setOperationBusy(true); setOperationError(""); }
    setLibraryNotice("");
    let saved = false;
    let savedTheme = { ref: source.ref, revision: source.revision };
    try {
      let refresh: ApplyRefresh | undefined;
      if (target === "codex" && copyName === null && !applyAfter) {
        const current = snapshot;
        if (current?.runtime?.activeRevision && current.engine.runtimeSessionId && current.desired.paused === false && current.engine.health === "healthy" &&
            current.desired.theme?.source === source.ref.source && current.desired.theme.id === source.ref.id) {
          const editedParameters = Object.keys(patch.parameters ?? {});
          const opacityOnly = source.mediaKind === "video" && Object.keys(patch).every(key => key === "parameters") && editedParameters.length > 0 &&
            editedParameters.every(key => key === "bubbleOpacity" || key === "surfaceOpacity" || key === "shellOpacity");
          refresh = { activeRevision: current.runtime.activeRevision, runtimeSessionId: current.engine.runtimeSessionId, ...(opacityOnly ? { opacityOnly: true as const } : {}) };
        }
      }
      if (!mounted.current) return;
      if (writesLibrary) {
        let value = await submitOperation(id, () => copyName !== null
          ? client.call("themes.copy", { operationId: id, theme: source.ref, expectedRevision: source.revision, patch: libraryPatch, name: copyName })
          : client.call("themes.update", { operationId: id, theme: source.ref, expectedRevision: source.revision, patch: libraryPatch }));
        const deadline = Date.now() + 180000;
        while (pendingOperation(value)) {
          await new Promise<void>(resolve => window.setTimeout(resolve, 1000));
          if (!mounted.current) return;
          if (Date.now() >= deadline) throw new UiMessageError(uiMessage("保存仍在处理，请先查询操作结果；不会自动继续应用。"));
          value = await client.call("operations.get", { operationId: id });
          setOperation(value);
        }
        if (!mounted.current) return;
        if (value.state !== "succeeded" || !value.resultTheme || !value.resultRevision) throw new UiMessageError(value.error ? diagnosticMessage(value.error) : uiMessage("保存结果待核对，草稿已保留。"));
        savedTheme = { ref: value.resultTheme, revision: value.resultRevision };
        saved = true;
        if (target === "antigravity" && selectionSequence.current === selection && applicationContext.current.application === target) {
          const updated = { ...source, ...metadata, ...savedTheme };
          setDetails(updated);
          setThemes(previous => previous.map(theme => identity(theme) === identity(source) ? updated : theme));
        }
      }
      if (target === "antigravity") {
        const current = antigravity.snapshot;
        const isCurrent = current?.connection === "connected" && current.renderer === "applied" && !current.paused &&
          current.theme?.source === savedTheme.ref.source && current.theme.id === savedTheme.ref.id && current.themeRevision === savedTheme.revision;
        if (parameters && Object.keys(parameters).length) await antigravity.saveForTheme(savedTheme, parameters);
        saved = true;
        if (applyAfter && !isCurrent) await applyTarget(savedTheme.ref, savedTheme.revision, target, { ...antigravity.theme!.storedParameters, ...parameters });
        setLibraryNotice(uiMessage("主题已保存。"));
        return;
      }
      saved = true;
      setLibraryNotice(uiMessage(applyAfter ? "主题已保存，正在准备应用；启动或重启时仍须确认。" : "主题已保存到主题库，当前 Codex 外观未切换。"));
      if ((applyAfter || refresh) && mounted.current) {
        await startApply(savedTheme.ref, savedTheme.revision, applyAfter ? undefined : refresh);
        setLibraryNotice(uiMessage(applyAfter ? "主题已保存，正在准备应用；启动或重启时仍须确认。" : "主题已保存，正在刷新当前皮肤。"));
      }
    } catch (error) {
      const reason = saved ? uiMessage("主题已保存，后续操作未完成：", undefined, { after: message(error) }) : message(error);
      if (mounted.current && writesLibrary) setOperationError(reason);
      throw new UiMessageError(reason);
    } finally {
      if (mounted.current) {
        if (writesLibrary) setOperationBusy(false);
        if (saved && writesLibrary) {
          setRefreshingEditor(selection);
          void client.call("themes.get", { theme: savedTheme.ref }).then(current => {
            if (!mounted.current || selectionSequence.current !== selection || applicationContext.current.application !== target) return;
            setSelected(identity(current)); setDetails(current);
            setThemes(previous => {
              const values = previous.map(theme => identity(theme) === identity(current) ? current : theme);
              return values.some(theme => identity(theme) === identity(current)) ? values : [...values, current];
            });
          }).catch(error => { if (mounted.current && selectionSequence.current === selection && applicationContext.current.application === target) setError(message(error)); })
            .finally(() => { if (mounted.current) setRefreshingEditor(previous => previous === selection ? null : previous); });
        }
      }
    }
  }

  async function confirm(accepted: boolean) {
    if (!client || !operation?.confirmation || codexOperationBusy) return;
    setOperationBusy(true); setOperationError("");
    try {
      const value = await client.call("operations.confirm", { operationId: operation.id, confirmationId: operation.confirmation.id, accepted });
      setOperation(value);
    } catch (error) { setOperationError(message(error)); }
    finally { setOperationBusy(false); }
  }

  async function refreshRuntime() {
    if (!client) return;
    setStatusError("");
    try {
      const current = await client.call("status.get", {});
      if (mounted.current && connected.current) {
        setSnapshot(previous => !previous || previous.backendSessionId !== current.backendSessionId || previous.sequence <= current.sequence ? current : previous);
        setActiveRead(value => value + 1);
      }
    } catch (error) { if (mounted.current) { setSnapshot(null); setStatusError(message(error)); } }
  }

  async function controlAppearance(method: AppearanceMutationMethod) {
    if (batchBusy || restoreBusy) return;
    const target = method.startsWith("antigravity.") ? "antigravity" : method.startsWith("dsh-next.") ? "dsh-next" : method.startsWith("dsh.") ? "dsh" : "claude", controller = appearances[target];
    try { await controller.run(method); } catch (error) { setFeedback(message(error)); }
  }

  async function controlRuntime(method: RuntimeMethod) {
    if (application !== "codex") return;
    if (!client || !hello?.capabilities.methods.includes(method) || (method === "skin.restore" && !snapshot?.runtime?.revision)) return;
    if (codexOperationBusy || batchBusy || restoreBusy) { setFeedback(uiMessage("请等待当前操作结束。")); return; }
    const id = `${hello.backendSessionId}:${crypto.randomUUID()}`;
    let expectedRuntimeRevision = snapshot?.runtime?.revision ?? "0".repeat(64);
    setOperationBusy(true); setOperationError("");
    try {
      if (method === "runtime.upgrade") {
        const current = await client.call("status.get", {});
        setSnapshot(previous => !previous || previous.backendSessionId !== current.backendSessionId || previous.sequence <= current.sequence ? current : previous);
        if (!current.runtime?.revision) throw new UiMessageError(uiMessage("运行状态暂不可用，请刷新后重试。"));
        if (!current.runtime.upgradeRequired) { setFeedback(uiMessage("当前未检测到需要升级的皮肤运行时。")); return; }
        if (!current.availability.upgrade?.allowed) throw new UiMessageError(uiMessage("当前无法升级皮肤运行时，请核对运行状态。"));
        expectedRuntimeRevision = current.runtime.revision;
      }
      await submitOperation(id, () => client.call(method, { operationId: id, expectedRuntimeRevision }));
    } catch (error) {
      if (error instanceof BridgeError && error.detail.code === "RUNTIME_CHANGED") {
        await refreshRuntime();
        if (mounted.current) setOperationError(uiMessage("运行状态已变化，请核对刷新后的状态再操作。"));
      } else if (mounted.current) setOperationError(message(error));
    } finally { if (mounted.current) setOperationBusy(false); }
  }

  async function deleteSelected() {
    if (!client || !hello || !details || !connected.current) return;
    const target = details;
    if (target.ref.source === "preset") {
      if (deletingPresets.current || !hello.capabilities.methods.includes("themes.deletePresets") || sharedBusy) return;
      deletingPresets.current = true;
      setPresetDeleteBusy(true);
      setBatchSummary(null);
      setLibraryNotice("");
      setOperationError("");
      setFeedback("");
      try {
        await client.call("themes.deletePresets", { ids: [target.ref.id] });
        if (!mounted.current) return;
        const key = identity(target);
        setThemes(previous => previous.filter(theme => identity(theme) !== key));
        setBatchSelected(previous => {
          if (!previous.has(key)) return previous;
          const next = new Map(previous);
          next.delete(key);
          return next;
        });
        if (applicationContext.current.selected === key) {
          selectionSequence.current++;
          setSelected("");
          setDetails(null);
          setLoadingDetails(false);
        }
        setLibraryRead(value => value + 1);
        setFeedback(uiMessage("已移除内置主题：{name}", { name: target.name }));
      } catch (error) {
        if (mounted.current) {
          setLibraryRead(value => value + 1);
          setFeedback(joinMessages([message(error), uiMessage("结果暂不确定，请刷新状态后核对；不会重复执行。")], " "));
        }
      } finally {
        deletingPresets.current = false;
        if (mounted.current) setPresetDeleteBusy(false);
      }
      return;
    }
    if (libraryBusy || isCurrentlyApplied(target.ref) || target.availability.delete?.allowed === false) return;
    const id = `${hello.backendSessionId}:${crypto.randomUUID()}`;
    setOperationBusy(true); setOperationError("");
    try {
      await submitOperation(id, () => client.call("themes.delete", { operationId: id, theme: target.ref, expectedRevision: target.revision }));
    } catch (error) { setOperationError(message(error)); }
    finally { if (mounted.current) setOperationBusy(false); }
  }

  async function deleteCommunity(local: NonNullable<CommunityTheme["downloaded"]>) {
    if (!client || !hello || libraryBusy) return;
    const id = `${hello.backendSessionId}:${crypto.randomUUID()}`;
    setOperationBusy(true); setOperationError("");
    try {
      const previousDelete = communityDelete.current;
      communityDelete.current = { id, version: local.version };
      try { await submitOperation(id, () => client.call("themes.delete", { operationId: id, theme: local.theme, expectedRevision: local.revision })); }
      catch (error) { if (importRefused(error)) communityDelete.current = previousDelete; throw error; }
    } catch (error) { setOperationError(message(error)); }
    finally { if (mounted.current) setOperationBusy(false); }
  }

  async function original(action: "files.saveOriginal" | "files.playOriginal" | "files.exportPackage") {
    if (!client || !details || fileBusy || batchBusy || restoreBusy) return;
    const selectedTheme = details;
    setFileBusy(true); setLibraryNotice("");
    try {
      if (action === "files.saveOriginal" || action === "files.exportPackage") {
        const result = await client.call(action, { theme: selectedTheme.ref, revision: selectedTheme.revision, ...(action === "files.exportPackage" && application === "antigravity" ? { application: "antigravity" as const } : {}) });
        if (mounted.current) setLibraryNotice(uiMessage(result.saved ? (action === "files.exportPackage" ? "主题包已导出。" : "原始素材已保存。") : "已取消保存。"));
      } else {
        const result = await client.call(action, { theme: selectedTheme.ref, revision: selectedTheme.revision });
        if (mounted.current) setLibraryNotice(uiMessage(result.opened ? "已在系统媒体应用中打开原始素材。" : "未能打开原始素材。"));
      }
    } catch (error) { if (mounted.current) setLibraryNotice(message(error)); }
    finally { if (mounted.current) setFileBusy(false); }
  }

  async function choose(theme: ThemeSummary) {
    if (!client || batchBusy || restoreBusy || (selected === identity(theme) && details)) return;
    const sequence = ++selectionSequence.current;
    setSelected(identity(theme)); setDetails(null); setLoadingDetails(true); setError("");
    setLibraryNotice("");
    try {
      const value = await client.call("themes.get", { theme: theme.ref });
      if (mounted.current && sequence === selectionSequence.current) setDetails(value);
    } catch (error) { if (mounted.current && sequence === selectionSequence.current) setError(message(error)); }
    finally { if (mounted.current && sequence === selectionSequence.current) setLoadingDetails(false); }
  }

  useEffect(() => {
    if (batchRunning || batchProposal) return;
    setBatchSelected(previous => {
      if (!previous.size) return previous;
      const byId = new Map(themes.map(theme => [identity(theme), theme]));
      let changed = false;
      const next = new Map<string, BatchDeleteItem>();
      for (const [key, item] of previous) {
        const current = byId.get(key);
        if (!current) { changed = true; continue; }
        if (current.revision !== item.revision || current.name !== item.name) {
          changed = true;
          next.set(key, { key, ref: current.ref, revision: current.revision, name: current.name });
        } else {
          next.set(key, item);
        }
      }
      return changed ? next : previous;
    });
  }, [themes, batchRunning, batchProposal]);

  function toggleBatchTheme(theme: ThemeSummary) {
    if (batchBusy) return;
    const key = identity(theme);
    setBatchSelected(previous => {
      const next = new Map(previous);
      if (next.has(key)) next.delete(key);
      else next.set(key, { key, ref: theme.ref, revision: theme.revision, name: theme.name });
      return next;
    });
  }

  function selectVisibleBatch(list: ThemeSummary[]) {
    if (batchBusy) return;
    setBatchSelected(previous => {
      const next = new Map(previous);
      for (const theme of list) next.set(identity(theme), { key: identity(theme), ref: theme.ref, revision: theme.revision, name: theme.name });
      return next;
    });
  }

  function clearBatchSelection() {
    if (batchBusy) return;
    setBatchSelected(new Map());
  }

  function exitBatchMode() {
    if (batchBusy) return;
    setBatchMode(false);
    setBatchSelected(new Map());
    setBatchProposal(null);
  }

  function requestBatchDelete() {
    if (!client || !hello || !connected.current || sharedBusy || !batchSelected.size) return;
    const targets = [...batchSelected.values()];
    const hasPreset = targets.some(item => item.ref.source === "preset");
    const hasSaved = targets.some(item => item.ref.source === "saved");
    if (hasPreset && !hello.capabilities.methods.includes("themes.deletePresets")) return;
    if (hasSaved && !hello.capabilities.methods.includes("themes.delete")) return;
    setBatchSummary(null);
    if (!hasSaved) {
      void executeBatchDelete(targets);
      return;
    }
    setBatchProposal(targets);
  }

  function cancelBatchProposal() {
    if (batchRunning) return;
    setBatchProposal(null);
    setFeedback(uiMessage("已取消批量删除。"));
  }

  function stopBatchDelete() {
    if (!batchRunning) return;
    batchStop.current = true;
    setBatchStopping(true);
    setFeedback(uiMessage("将在当前项结束后停止；已接受的任务继续完成。"));
  }

  async function executeBatchDelete(targets: BatchDeleteItem[]) {
    if (!client || !hello || !connected.current || batchRunning || !targets.length) return;
    setBatchProposal(null);
    batchStop.current = false;
    batchActive.current = true;
    batchOwnOpIds.current.clear();
    setBatchWaitingPrior(false);
    setBatchStopping(false);
    setBatchRunning(true);
    setBatchSummary(null);
    setLibraryNotice("");

    const deletedKeys = new Set<string>();
    const missingKeys = new Set<string>();
    const protectedKeys = new Set<string>();
    const items: BatchSummary["items"] = [];
    let deletedCount = 0, protectedCount = 0, failedCount = 0;
    let cleanupPending = false, stopped = false, refreshNeeded = false;
    let presetResultUncertain = false, presetLibraryRefreshed = false;
    let presetDeleteError: UiMessage | null = null;
    let channelWaitError: UiMessage | null = null;
    let pendingId: string | null = null, pendingKey: string | null = null;
    let justAppliedByPrior: ThemeRef | null = null;

    try {
      const appliedRefs = applicationContext.current.currentlyAppliedRefs;
      const presetTargets: BatchDeleteItem[] = [];
      const savedTargets: BatchDeleteItem[] = [];
      for (const target of targets) {
        if (appliedRefs.some(ref => ref.source === target.ref.source && ref.id === target.ref.id)) {
          protectedCount++;
          protectedKeys.add(target.key);
          items.push({ key: target.key, name: target.name, detail: uiMessage("当前正在应用，已跳过。") });
        } else if (target.ref.source === "preset") {
          presetTargets.push(target);
        } else {
          savedTargets.push(target);
        }
      }

      if (presetTargets.length > 0) {
        if (!mounted.current || !connected.current || batchStop.current) {
          stopped = true;
        } else {
          const progress = uiMessage("正在移除内置主题（{count} 项）…", { count: presetTargets.length });
          setBatchProgress(progress);
          setFeedback(progress);
          try {
            await client.call("themes.deletePresets", { ids: presetTargets.map(item => item.ref.id) });
            if (!mounted.current) return;
            const presetKeys = new Set(presetTargets.map(item => item.key));
            deletedCount += presetTargets.length;
            for (const key of presetKeys) deletedKeys.add(key);
            setThemes(previous => previous.filter(theme => !presetKeys.has(identity(theme))));
            if (applicationContext.current.selected && presetKeys.has(applicationContext.current.selected)) {
              selectionSequence.current++;
              setSelected("");
              setDetails(null);
              setLoadingDetails(false);
            }
            refreshNeeded = true;
          } catch (error) {
            const err = message(error);
            presetDeleteError = err;
            if (mounted.current) setFeedback(err);
            // Marker writes can partially succeed before the request fails.
            presetResultUncertain = true;
            refreshNeeded = true;
            try {
              const library = await readLibrary(client);
              if (!mounted.current) return;
              setThemes(library.themes);
              presetLibraryRefreshed = true;
              if (library.warnings.length === 0) {
                const visible = new Set(library.themes.map(identity));
                for (const item of presetTargets) {
                  if (!visible.has(item.key)) { deletedKeys.add(item.key); deletedCount++; }
                }
                presetResultUncertain = false;
              }
            } catch (refreshError) {
              if (mounted.current) setError(message(refreshError));
            }
            failedCount += presetTargets.length - deletedKeys.size;
            for (const item of presetTargets) {
              if (!deletedKeys.has(item.key)) items.push({ key: item.key, name: item.name, detail: err });
            }
            stopped = true;
          }
        }
      }

      const syncTrackedOperation = (value: OperationSnapshot) => {
        if (!mounted.current) return;
        setOperation(previous => previous?.id === value.id && (!pendingOperation(previous) && pendingOperation(value) || previous.updatedAt > value.updatedAt) ? previous : value);
        if (value.snapshot?.backendSessionId === hello.backendSessionId) {
          setSnapshot(previous => !previous || previous.backendSessionId !== value.snapshot!.backendSessionId || previous.sequence <= value.snapshot!.sequence ? value.snapshot : previous);
        }
      };

      const needsSavedChannelWait = () => {
        const ctx = applicationContext.current;
        return ctx.codexOperationBusy || pendingOperation(ctx.operation) ||
          (!!ctx.operationId && ctx.operation?.id !== ctx.operationId);
      };

      if (!stopped && savedTargets.length > 0 && needsSavedChannelWait()) {
        setBatchWaitingPrior(true);
        const waitProgress = uiMessage("请等待当前操作结束。");
        setBatchProgress(waitProgress);
        setFeedback(waitProgress);
        const waitDeadline = Date.now() + 180000;

        while (!stopped && needsSavedChannelWait()) {
          if (!mounted.current || !connected.current || batchStop.current) {
            stopped = true;
            break;
          }
          if (Date.now() >= waitDeadline) {
            channelWaitError = waitProgress;
            stopped = true;
            break;
          }

          const ctx = applicationContext.current;
          const prior = ctx.operation;
          if (pendingOperation(prior)) {
            if (ctx.operationError && prior!.state === "awaitingConfirmation") {
              channelWaitError = ctx.operationError;
              stopped = true;
              break;
            }
            try {
              const settled = await trackImport(
                client,
                prior!,
                () => mounted.current && connected.current && !batchStop.current && Date.now() < waitDeadline && !(applicationContext.current.operationError && applicationContext.current.operation?.state === "awaitingConfirmation"),
                syncTrackedOperation,
              );
              if (!mounted.current) return;
              if (settled.state === "indeterminate") {
                channelWaitError = operationFeedback(settled);
                stopped = true;
                break;
              }
              if (settled.state === "succeeded" && ["skin.apply", "skin.resume", "runtime.repair", "runtime.upgrade"].includes(settled.method) &&
                  settled.effects.rendererApplied === true && !!settled.runtimeSessionId) {
                justAppliedByPrior = settled.theme;
              }
            } catch (waitError) {
              if (!mounted.current) return;
              if (applicationContext.current.operationError && applicationContext.current.operation?.state === "awaitingConfirmation") {
                channelWaitError = applicationContext.current.operationError;
                stopped = true;
                break;
              }
              if (batchStop.current || !connected.current) {
                stopped = true;
                break;
              }
              if (Date.now() >= waitDeadline) {
                channelWaitError = waitProgress;
                stopped = true;
                break;
              }
              channelWaitError = message(waitError);
              setOperationError(channelWaitError);
              stopped = true;
              break;
            }
            continue;
          }

          if (ctx.operationId && ctx.operation?.id !== ctx.operationId && !ctx.codexOperationBusy) {
            try {
              const recovered = await client.call("operations.get", { operationId: ctx.operationId });
              if (!mounted.current) return;
              setOperationError("");
              syncTrackedOperation(recovered);
              if (recovered.state === "indeterminate") {
                channelWaitError = operationFeedback(recovered);
                stopped = true;
                break;
              }
            } catch (waitError) {
              if (!mounted.current) return;
              channelWaitError = message(waitError);
              setOperationError(channelWaitError);
              stopped = true;
              break;
            }
            continue;
          }

          await new Promise<void>(resolve => window.setTimeout(resolve, 250));
        }
        if (mounted.current) setBatchWaitingPrior(false);
      }

      const cancelPending = async (op: OperationSnapshot) => {
        if (!op.confirmation) return;
        const cancelled = await client.call("operations.confirm", { operationId: op.id, confirmationId: op.confirmation.id, accepted: false });
        if (mounted.current) setOperation(cancelled);
      };

      const totalExecutable = presetTargets.length + savedTargets.length;
      for (let index = 0; !stopped && index < savedTargets.length; index++) {
        if (!mounted.current || !connected.current || batchStop.current) { stopped = true; break; }
        const target = savedTargets[index]!;
        const currentApplied = applicationContext.current.currentlyAppliedRefs;
        if (currentApplied.some(ref => ref.source === target.ref.source && ref.id === target.ref.id) ||
            (justAppliedByPrior && justAppliedByPrior.source === target.ref.source && justAppliedByPrior.id === target.ref.id)) {
          protectedCount++;
          protectedKeys.add(target.key);
          items.push({ key: target.key, name: target.name, detail: uiMessage("当前正在应用，已跳过。") });
          continue;
        }
        const progress = uiMessage("正在删除 {current}/{total}：{name}", { current: presetTargets.length + index + 1, total: totalExecutable, name: target.name });
        setBatchProgress(progress);
        setFeedback(progress);
        setOperationError("");

        const id = `${hello.backendSessionId}:${crypto.randomUUID()}`;
        batchOwnOpIds.current.add(id);
        let initial: OperationSnapshot;
        try {
          initial = await submitOperation(id, () => client.call("themes.delete", { operationId: id, theme: target.ref, expectedRevision: target.revision }));
        } catch (error) {
          if (error instanceof BridgeError && error.detail.code === "THEME_PROTECTED") {
            protectedCount++;
            protectedKeys.add(target.key);
            items.push({ key: target.key, name: target.name, detail: diagnosticMessage(error.detail) });
            continue;
          }
          if (error instanceof BridgeError && ["THEME_NOT_FOUND", "THEME_CHANGED", "THEME_INVALID"].includes(error.detail.code)) {
            if (error.detail.code === "THEME_NOT_FOUND") missingKeys.add(target.key);
            failedCount++;
            items.push({ key: target.key, name: target.name, detail: diagnosticMessage(error.detail) });
            continue;
          }
          if (!(importRefused(error) || deleteRefused(error))) {
            pendingId = id;
            pendingKey = target.key;
          }
          const err = message(error);
          if (mounted.current) setOperationError(err);
          failedCount++;
          items.push({ key: target.key, name: target.name, detail: err });
          stopped = true;
          break;
        }

        if (!mounted.current || !connected.current) {
          pendingId = id;
          pendingKey = target.key;
          failedCount++;
          items.push({ key: target.key, name: target.name, detail: uiMessage("管理器连接已关闭，请重新连接；已接受的操作不会自动重试。") });
          stopped = true;
          break;
        }

        let current = initial;
        if (initial.state === "awaitingConfirmation") {
          if (batchStop.current) {
            try { await cancelPending(initial); }
            catch (cancelErr) {
              const err = message(cancelErr);
              if (mounted.current) setOperationError(err);
              pendingId = id;
              pendingKey = target.key;
              failedCount++;
              items.push({ key: target.key, name: target.name, detail: err });
            }
            stopped = true;
            break;
          }
          const challengeMatches = !!initial.confirmation && initial.method === "themes.delete" &&
            initial.theme.source === target.ref.source && initial.theme.id === target.ref.id && initial.expectedRevision === target.revision;
          if (!challengeMatches) {
            try { await cancelPending(initial); }
            catch (cancelErr) {
              const err = message(cancelErr);
              if (mounted.current) setOperationError(err);
              pendingId = id;
              pendingKey = target.key;
              failedCount++;
              items.push({ key: target.key, name: target.name, detail: err });
              stopped = true;
              break;
            }
            failedCount++;
            items.push({ key: target.key, name: target.name, detail: uiMessage("删除挑战与所选主题或版本不一致，已取消该项。") });
            continue;
          }
          try {
            current = await client.call("operations.confirm", { operationId: initial.id, confirmationId: initial.confirmation!.id, accepted: true });
            if (mounted.current) setOperation(current);
          } catch (error) {
            if (error instanceof BridgeError && error.detail.code === "CONFIRMATION_EXPIRED") {
              failedCount++;
              items.push({ key: target.key, name: target.name, detail: diagnosticMessage(error.detail) });
              continue;
            }
            if (error instanceof BridgeError && error.detail.code === "BUSY") {
              try { await cancelPending(initial); }
              catch (cancelErr) {
                pendingId = id;
                pendingKey = target.key;
                if (mounted.current) setOperationError(message(cancelErr));
              }
              failedCount++;
              items.push({ key: target.key, name: target.name, detail: diagnosticMessage(error.detail) });
              stopped = true;
              break;
            }
            pendingId = id;
            pendingKey = target.key;
            const err = message(error);
            if (mounted.current) setOperationError(err);
            failedCount++;
            items.push({ key: target.key, name: target.name, detail: err });
            stopped = true;
            break;
          }
        }

        let result: OperationSnapshot;
        try {
          result = await trackImport(client, current, () => mounted.current, syncTrackedOperation);
        } catch (error) {
          if (!mounted.current) return;
          pendingId = id;
          pendingKey = target.key;
          const err = message(error);
          setOperationError(err);
          failedCount++;
          items.push({ key: target.key, name: target.name, detail: err });
          stopped = true;
          break;
        }

        if (result.state === "awaitingConfirmation") {
          try { await cancelPending(result); }
          catch (cancelErr) {
            const err = message(cancelErr);
            if (mounted.current) setOperationError(err);
            pendingId = id;
            pendingKey = target.key;
            failedCount++;
            items.push({ key: target.key, name: target.name, detail: err });
            stopped = true;
            break;
          }
          failedCount++;
          items.push({ key: target.key, name: target.name, detail: uiMessage("删除挑战与所选主题或版本不一致，已取消该项。") });
          continue;
        }

        if (result.state === "succeeded" && result.deleted !== false) {
          deletedCount++;
          deletedKeys.add(target.key);
          refreshNeeded = true;
          if (result.cleanupPending) cleanupPending = true;
        } else if (result.state === "indeterminate") {
          pendingId = id;
          pendingKey = target.key;
          failedCount++;
          items.push({ key: target.key, name: target.name, detail: result.error ? diagnosticMessage(result.error) : uiMessage("结果待核对") });
          stopped = true;
          break;
        } else if (result.error?.code === "THEME_PROTECTED") {
          protectedCount++;
          protectedKeys.add(target.key);
          items.push({ key: target.key, name: target.name, detail: diagnosticMessage(result.error) });
        } else {
          if (result.error?.code === "THEME_NOT_FOUND") missingKeys.add(target.key);
          failedCount++;
          items.push({ key: target.key, name: target.name, detail: result.error ? diagnosticMessage(result.error) : uiMessage("操作未完成") });
        }
      }

      if (!mounted.current) return;

      const removedKeys = new Set([...deletedKeys, ...missingKeys]);
      if (removedKeys.size > 0) {
        setThemes(previous => previous.filter(theme => !removedKeys.has(identity(theme))));
        if (applicationContext.current.selected && removedKeys.has(applicationContext.current.selected)) {
          selectionSequence.current++;
          setSelected("");
          setDetails(null);
          setLoadingDetails(false);
        }
      }
      if (!presetLibraryRefreshed && (refreshNeeded || removedKeys.size > 0)) {
        setLibraryRead(value => value + 1);
      }

      setBatchSelected(previous => {
        const next = new Map(previous);
        for (const key of deletedKeys) next.delete(key);
        for (const key of missingKeys) next.delete(key);
        for (const key of protectedKeys) next.delete(key);
        if (next.size === 0) setBatchMode(false);
        return next;
      });

      const summary: BatchSummary = {
        deleted: deletedCount,
        protectedCount,
        failed: failedCount,
        notRun: Math.max(0, targets.length - deletedCount - protectedCount - failedCount),
        stopped,
        cleanupPending,
        uncertain: !!pendingId || presetResultUncertain,
        notice: channelWaitError,
        items,
        pendingId,
        pendingKey,
      };
      setBatchSummary(summary);
      const headline = presetDeleteError && failedCount === 0
        ? joinMessages([batchHeadline(summary), presetDeleteError], " ") : batchHeadline(summary);
      setFeedback(items.length
        ? joinMessages([headline, joinMessages(items.slice(0, 3).map(item => uiMessage("{name}：{detail}", { name: item.name, detail: item.detail })), "；")], " ")
        : headline);
    } finally {
      batchActive.current = false;
      batchOwnOpIds.current.clear();
      if (mounted.current) {
        setBatchWaitingPrior(false);
        setBatchProgress(null);
        setBatchStopping(false);
        setBatchRunning(false);
      }
    }
  }

  function batchHeadline(summary: BatchSummary): UiMessage {
    let headline: UiMessage;
    if (!summary.stopped && summary.protectedCount === 0 && summary.failed === 0 && summary.notRun === 0) {
      headline = uiMessage("批量删除完成：已删除 {deleted} 个主题。", { deleted: summary.deleted });
    } else {
      const parts: UiMessage[] = [uiMessage("已删除 {count} 个", { count: summary.deleted })];
      if (summary.protectedCount > 0) parts.push(uiMessage("跳过正在应用 {count} 个", { count: summary.protectedCount }));
      if (summary.failed > 0) parts.push(uiMessage("未完成 {count} 个", { count: summary.failed }));
      if (summary.notRun > 0) parts.push(uiMessage("未执行 {count} 个", { count: summary.notRun }));
      headline = uiMessage(summary.stopped ? "批量删除已停止：" : "批量删除结束：", undefined, {
        after: uiMessage("。", undefined, { before: joinMessages(parts, "，") }),
      });
    }
    if (summary.cleanupPending) headline = joinMessages([headline, uiMessage("隔离素材清理未完成，请读取恢复记录。")], " ");
    if (summary.uncertain) headline = joinMessages([headline, uiMessage("结果暂不确定，请刷新状态后核对；不会重复执行。")], " ");
    if (summary.notice) headline = joinMessages([headline, summary.notice], " ");
    return headline;
  }

  const busy = operationBusy || batchBusy || restoreBusy || presetDeleteBusy;
  async function restorePresets() {
    if (restoringPresets.current || !client || !hello?.capabilities.methods.includes("themes.restorePresets") || !connected.current || libraryBusy || busy || loading || loadingList.current || batchMode) return;
    restoringPresets.current = true;
    setRestoreBusy(true);
    setBatchSummary(null);
    setLibraryNotice("");
    setFeedback("");
    try {
      const result = await client.call("themes.restorePresets", {});
      if (!mounted.current) return;
      setLibraryRead(value => value + 1);
      setFeedback(result.restored > 0
        ? uiMessage("已恢复 {count} 项隐藏的内置皮肤。", { count: result.restored })
        : uiMessage("没有需要恢复的内置皮肤。"));
    } catch (error) {
      if (mounted.current) setFeedback(message(error));
    } finally {
      restoringPresets.current = false;
      if (mounted.current) setRestoreBusy(false);
    }
  }
  useEffect(() => {
    if (!hello || !client || busy || loading || loadingList.current || libraryRead <= handledLibraryRead.current) return;
    handledLibraryRead.current = libraryRead;
    void load(true);
  }, [hello, client, busy, loading, libraryRead]);

  const canApply = application === "codex" && !!hello?.capabilities.methods.includes("skin.apply") && !!details;
  const confirmation = operation ? confirmationText(language, operation) : null;
  const detailProps = {
    client,
    hello,
    theme: details,
    loading: loadingDetails,
    busy,
    draftDirty,
    canApply,
    onStartupBusy: onCodexStartupBusy,
    onApply: () => { void apply(); },
    onOriginal: (action: "files.saveOriginal" | "files.playOriginal" | "files.exportPackage") => { void original(action); },
    onQuickSave: async (parameters: Partial<ThemeParameters>) => {
      await saveTheme({ parameters }, null, false);
    },
  };

  useEffect(() => { if (error) setFeedback(error); }, [error]);
  useEffect(() => { if (application === "codex" && statusError) setFeedback(statusError); }, [statusError, application]);
  useEffect(() => { if (application !== "codex" && (appearance.statusError || appearance.parametersError)) setFeedback(appearance.statusError || appearance.parametersError); }, [application, appearance.statusError, appearance.parametersError]);
  useEffect(() => { if (libraryNotice) setFeedback(libraryNotice); }, [libraryNotice]);
  useEffect(() => { if (operationError) setFeedback(operationError); }, [operationError]);
  useEffect(() => { if (operation && !batchActive.current) { const value = operationFeedback(operation); if (value) setFeedback(value); } }, [operation?.id, operation?.state, operation?.error?.message]);
  useEffect(() => {
    if (operation?.state === "succeeded" && ["themes.delete", "library.recover"].includes(operation.method)) setLibraryRead(value => value + 1);
    if (operation?.state === "succeeded" && operation.id === communityDelete.current?.id) { onCommunityDownload(communityDelete.current.version, null); communityDelete.current = null; }
  }, [operation?.id, operation?.state]);

  useEffect(() => {
    if (batchRunning || batchActive.current || !operation || batchSummary?.pendingId !== operation.id || pendingOperation(operation)) return;
    const pendingKey = batchSummary.pendingKey;
    setOperationError("");
    const notice = operationFeedback(operation);
    if (notice) setFeedback(notice);
    if (operation.state === "succeeded" && operation.deleted !== false) {
      if (pendingKey) {
        setThemes(previous => previous.filter(theme => identity(theme) !== pendingKey));
        if (selected === pendingKey) { selectionSequence.current++; setSelected(""); setDetails(null); setLoadingDetails(false); }
        setBatchSelected(previous => {
          if (!previous.has(pendingKey)) return previous;
          const next = new Map(previous);
          next.delete(pendingKey);
          if (next.size === 0) setBatchMode(false);
          return next;
        });
      }
      setBatchSummary(previous => previous && previous.pendingId === operation.id ? {
        ...previous,
        deleted: previous.deleted + 1,
        failed: Math.max(0, previous.failed - 1),
        cleanupPending: previous.cleanupPending || !!operation.cleanupPending,
        uncertain: false,
        pendingId: null,
        pendingKey: null,
        items: pendingKey ? previous.items.filter(item => item.key !== pendingKey) : previous.items,
      } : previous);
    } else if (operation.state === "cancelled") {
      setBatchSummary(previous => previous && previous.pendingId === operation.id ? {
        ...previous,
        failed: Math.max(0, previous.failed - 1),
        notRun: previous.notRun + 1,
        uncertain: false,
        pendingId: null,
        pendingKey: null,
        items: pendingKey ? previous.items.filter(item => item.key !== pendingKey) : previous.items,
      } : previous);
    } else if (operation.state === "failed") {
      setBatchSummary(previous => previous && previous.pendingId === operation.id ? {
        ...previous,
        uncertain: false,
        pendingId: null,
        pendingKey: null,
        items: pendingKey && operation.error
          ? previous.items.map(item => item.key === pendingKey ? { ...item, detail: diagnosticMessage(operation.error!) } : item)
          : previous.items,
      } : previous);
    }
  }, [operation?.id, operation?.state, batchSummary?.pendingId, batchRunning]);

  const renderedFeedback = operation?.state === "awaitingConfirmation" && !batchRunning && !operationError ? "" : msg(feedback);
  useEffect(() => {
    if (!renderedFeedback) return;
    setToastText(renderedFeedback);
    const timer = window.setTimeout(() => setToastText(current => current === renderedFeedback ? "" : current), 2600);
    return () => window.clearTimeout(timer);
  }, [renderedFeedback]);

  const openUpdates = () => { setUtility("updates"); setUpdateCheck(value => value + 1); };
  const appearanceApplied = !!hello && !disconnected && !appearance.statusError && appearance.snapshot?.connection === "connected" &&
    appearance.snapshot.renderer === "applied" && !appearance.snapshot.paused;
  const runtimeLabel = disconnected ? tr("需要重新连接") : !hello ? tr("正在连接本地管理器…") : statusError || !snapshot ? tr("状态暂不可用") : !snapshot.desired.theme ? tr(snapshot.renderer.status === "removed" || snapshot.engine.health === "healthy" ? "原生面板" : health[snapshot.engine.health]) : snapshot.desired.paused ? tr("已暂停") : tr(snapshot.engine.health === "healthy" && !codexApplied ? "已连接" : health[snapshot.engine.health]);
  const appearanceLabel = disconnected ? tr("需要重新连接") : !hello ? tr("正在连接本地管理器…") : !appearance.supported ? tr("暂不支持") : appearance.statusError || !appearance.snapshot ? tr("状态暂不可用") : application === "claude" && appearance.snapshot.connection === "awaiting-debugger" ? tr("等待开启调试") : appearance.snapshot.connection !== "connected" ? tr("未连接") : appearance.snapshot.paused ? tr("已暂停") : tr(appearance.snapshot.renderer === "applied" ? "运行中" : "已连接");
  const isHealthy = application === "codex" ? codexApplied : appearanceApplied;
  const isPaused = !!hello && !disconnected && (application === "codex" ? !statusError && !!snapshot?.desired.paused && !!snapshot.desired.theme : !appearance.statusError && !!appearance.snapshot?.paused && !!appearance.snapshot.theme);

  const appliedThemeRef = application === "codex"
    ? codexApplied ? snapshot?.renderer.theme : null
    : appearanceApplied ? appearance.snapshot?.theme : null;
  const activeThemeId = appliedThemeRef ? `${appliedThemeRef.source}:${appliedThemeRef.id}` : "";
  const currentSkinName = !hello || disconnected
    ? tr("未连接")
    : (application === "codex" ? statusError || !snapshot : appearance.statusError || !appearance.snapshot)
      ? tr("状态暂不可用")
      : appliedThemeRef
        ? themes.find(theme => theme.ref.source === appliedThemeRef.source && theme.ref.id === appliedThemeRef.id)?.name ??
          (application === "codex" && activeSkin?.ref.source === appliedThemeRef.source && activeSkin.ref.id === appliedThemeRef.id ? activeSkin.name : appliedThemeRef.id)
        : application === "codex" && !snapshot!.desired.theme
          ? tr(snapshot!.renderer.status === "removed" || snapshot!.engine.health === "healthy" ? "原生面板" : "未应用主题")
          : tr(isPaused ? "已暂停" : (application === "codex" ? snapshot?.engine.health === "healthy" : appearance.snapshot?.connection === "connected") ? "尚未核验" : "未应用主题");

  const settingsThemes = useMemo(() => {
    const q = settingsFilter.trim().toLowerCase();
    return themes.filter(theme =>
      (settingsSource === "all" || theme.ref.source === settingsSource) &&
      (!q || theme.name.toLowerCase().includes(q) || theme.tags.some(tag => tag.toLowerCase().includes(q)))
    );
  }, [themes, settingsFilter, settingsSource]);

  const canRuntimeToggle = !busy && (application === "codex"
    ? !!snapshot?.desired.theme && !!hello?.capabilities.methods.includes(snapshot.desired.paused ? "skin.resume" : "skin.pause")
    : appearance.supported && appearance.snapshot?.connection === "connected" && !!hello?.capabilities.methods.includes(`${application}.${appearance.snapshot.paused ? "resume" : "pause"}`));

  const runtimeUpgradeReady = application === "codex" && !!snapshot?.runtime?.upgradeRequired && !!snapshot.availability.upgrade?.allowed;

  return (
    <LanguageContext.Provider value={language}>
      <NativeAppearanceContext.Provider value={{ codex: snapshot?.nativeAppearance, claude: claude.snapshot?.nativeAppearance, dsh: dsh.snapshot?.nativeAppearance, "dsh-next": dshNext.snapshot?.nativeAppearance, antigravity: antigravity.snapshot?.nativeAppearance }}>
      <div className="app" data-ui-style={uiStyle}>
        <div className="ambient-canvas" aria-hidden="true">
          <div className="ambient-orb orb-primary" />
          <div className="ambient-orb orb-secondary" />
        </div>

        {toastText && (
          <div className="floating-toast" role="status" aria-live="polite">
            <span className="floating-toast-dot" />
            <span className="floating-toast-text">{toastText}</span>
          </div>
        )}

        <header className="desktop-header">
          <div className="header-brand-nav">
            <div className="brand-logo">
              {/* Inline the bundled SVG so the brand works within the offline page's CSP. */}
              <span className="brand-mark" aria-hidden="true" dangerouslySetInnerHTML={{ __html: dreamSkinLogo }} />
              <span className="brand-text"><span className="brand-text-dream">Dream</span>{" "}<span className="brand-text-skin">Skin</span></span>
            </div>

            <nav className="page-navigation" aria-label={tr("管理器页面")}>
              {[
                { id: "console" as const, label: t("console"), icon: LayoutGridIcon, dirty: false },
                { id: "community" as const, label: t("community"), icon: CompassIcon, dirty: false },
                { id: "import" as const, label: t("import"), icon: ImageIcon, dirty: importDirty },
                { id: "settings" as const, label: t("settings"), icon: SlidersIcon, dirty: draftDirty },
              ].map(item => {
                const Icon = item.icon;
                const active = page === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    aria-controls={`page-${item.id}`}
                    onClick={() => goPage(item.id)}
                  >
                    <Icon className="nav-icon" />
                    <span>{item.label}</span>
                    {item.dirty && <span className="nav-dirty-dot" title={tr(" · 有草稿")} />}
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="header-actions">
            <div className="style-switcher" role="group" aria-label={tr("切换界面主题风格")} title={tr("切换界面主题风格")}>
              {UI_STYLES.map(item => {
                const active = uiStyle === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={active}
                    className={`style-pill style-pill--${item.id} ${active ? "active" : ""}`}
                    onClick={() => {
                      if (uiStyle !== item.id) {
                        setUiStyle(item.id);
                      }
                    }}
                  >
                    <span className={`style-swatch swatch-${item.id}`} aria-hidden="true" />
                    <span>{tr(item.label)}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              className={`runtime-capsule ${isHealthy ? "healthy" : isPaused ? "paused" : ""}`}
              disabled={!canRuntimeToggle}
              onClick={() => {
                if (application === "codex") {
                  void controlRuntime(snapshot?.desired.paused ? "skin.resume" : "skin.pause");
                } else if (appearance.snapshot) {
                  void controlAppearance(`${application}.${appearance.snapshot.paused ? "resume" : "pause"}`);
                }
              }}
              title={
                application !== "codex"
                  ? [appearanceLabel, ...(appearance.snapshot?.diagnostics.map(item => msg(diagnosticMessage(item))) ?? [])].join("\n")
                  : snapshot
                  ? [runtimeLabel, tr(renderer[snapshot.renderer.status]), ...snapshot.diagnostics.map(item => msg(diagnosticMessage(item)))].join("\n")
                  : runtimeLabel
              }
            >
              <span className="pulse-indicator" />
              <span className="runtime-label">{applicationNames[application]} · {application === "codex" ? runtimeLabel : appearanceLabel}</span>
            </button>

            {hello?.platform === "macos" && hello.capabilities.methods.includes("desktop.get") && (
              <button
                type="button"
                className="btn-header-utility"
                onClick={() => setUtility("system")}
                title={t("system")}
                aria-label={t("system")}
              >
                <InfoIcon className="btn-icon-sm" />
                <span className="hide-compact">{t("system")}</span>
              </button>
            )}

            <div className="current-skin-name" title={currentSkinName}>
              <ImageIcon />
              <span>{currentSkinName}</span>
            </div>
          </div>
        </header>

        <main className="workspace-shell">
          <aside className="application-rail">
            <ApplicationTargets
              value={application}
              onChange={setApplication}
              activeStatus={{
                codex: codexApplied,
                claude: !!hello && !disconnected && !claude.statusError && claude.snapshot?.connection === "connected" && claude.snapshot.renderer === "applied" && !claude.snapshot.paused,
                dsh: !!hello && !disconnected && !dsh.statusError && dsh.snapshot?.connection === "connected" && dsh.snapshot.renderer === "applied" && !dsh.snapshot.paused,
                "dsh-next": !!hello && !disconnected && !dshNext.statusError && dshNext.snapshot?.connection === "connected" && dshNext.snapshot.renderer === "applied" && !dshNext.snapshot.paused,
                antigravity: !!hello && !disconnected && !antigravity.statusError && antigravity.snapshot?.connection === "connected" && antigravity.snapshot.renderer === "applied" && !antigravity.snapshot.paused,
              }}
              version={hello?.versions.application}
              upgradeAvailable={runtimeUpgradeReady}
              updateAvailable={updateAvailable}
              onUpgradeOrUpdates={hello ? () => {
                if (runtimeUpgradeReady) void controlRuntime("runtime.upgrade");
                else openUpdates();
              } : undefined}
              disabled={batchBusy || restoreBusy}
            />
          </aside>

          <div className="manager-workspace">
            {!batchOwnOpIds.current.has(operation?.id ?? "") && !operationError && operation?.state === "awaitingConfirmation" && operation.confirmation && (application === "codex" || libraryOperationBusy || batchWaitingPrior) && (
              <ConfirmationDialog title={tr("确认所选操作")} modal={operation.method === "skin.restore" || libraryOperationBusy} onCancel={() => void confirm(false)}>
                <p>{confirmation?.reason ?? operation.confirmation.reason}</p>
                <p>{operation.method === "themes.delete" && operation.id === communityDelete.current?.id ? tr("将删除此社区主题的本地储存，不影响后续二次下载使用。") : confirmation?.impact ?? operation.confirmation.impact}</p>
                {operationError && <p className="field-error" role="alert">{msg(operationError)}</p>}
                <div className="editor-actions">
                  <button type="button" disabled={!hello || codexOperationBusy} onClick={() => void confirm(false)}>{tr("取消")}</button>
                  <button type="button" className="confirm-accept" disabled={!hello || codexOperationBusy} onClick={() => void confirm(true)}>
                    {tr(operation.method === "themes.delete" ? "确认删除" : "继续")}
                  </button>
                </div>
              </ConfirmationDialog>
            )}

            {batchProposal && (() => {
              const presetCount = batchProposal.filter(item => item.ref.source === "preset").length;
              const savedCount = batchProposal.length - presetCount;
              const impactText = presetCount > 0 && savedCount > 0
                ? tr("所选包含 {preset} 个内置主题与 {saved} 个我的主题：内置主题将隐藏且升级后仍保持隐藏；我的主题及其本地素材将永久删除，无法撤销。", { preset: presetCount, saved: savedCount })
                : presetCount > 0
                  ? tr("内置主题将从主题库中隐藏，素材和参数会保留，升级后仍保持隐藏。")
                  : tr("自定义主题及其本地素材将永久删除，无法撤销；失败时可能需要完成隔离素材清理。");
              return (
                <ConfirmationDialog title={tr("确认批量删除")} modal onCancel={cancelBatchProposal}>
                  <p>{tr("删除所选的 {count} 个主题？", { count: batchProposal.length })}</p>
                  <p>{impactText}</p>
                  <ul className="batch-confirm-list">
                    {batchProposal.map(item => (
                      <li key={item.key}>
                        <span className="batch-confirm-name" title={item.name}>{item.name}</span>
                        <span className="batch-confirm-badge">{tr(item.ref.source === "preset" ? "内置" : "我的")}</span>
                      </li>
                    ))}
                  </ul>
                  <div className="editor-actions">
                    <button type="button" disabled={batchRunning} onClick={cancelBatchProposal}>{tr("取消")}</button>
                    <button type="button" className="danger" disabled={!hello || batchRunning} onClick={() => void executeBatchDelete(batchProposal)}>
                      {tr("确认删除")}
                    </button>
                  </div>
                </ConfirmationDialog>
              );
            })()}

            <section id="page-import" className="manager-page" aria-labelledby="page-import-title" hidden={page !== "import"}>
              <h2 id="page-import-title" className="visually-hidden" tabIndex={-1}>{tr("导入图片")}</h2>
              {client && hello?.capabilities.methods.includes("themes.create") && (
                <div className="import-page-shell">
                  {hello.capabilities.methods.includes("themes.importPackage") && (
                    <div className="import-mode-bar">
                      <div className="source-segmented" role="tablist" aria-label={tr("导入图片")}>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={importMode === "media"}
                          className={`source-chip ${importMode === "media" ? "active" : ""}`}
                          disabled={busy || libraryBusy}
                          onClick={() => setImportMode("media")}
                        >
                          <ImageIcon className="btn-icon-xs" />
                          <span>{tr("素材创作导入")}</span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={importMode === "package"}
                          className={`source-chip ${importMode === "package" ? "active" : ""}`}
                          disabled={busy || libraryBusy}
                          onClick={() => setImportMode("package")}
                        >
                          <PackageIcon className="btn-icon-xs" />
                          <span>{tr("主题包导入 (.cdskin)")}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="import-mode-body" hidden={importMode !== "media"}>
                    <ImportPanel
                      client={client}
                      hello={hello}
                      busy={busy || libraryBusy}
                      visible={page === "import" && importMode === "media"}
                      operation={operation}
                      application={application}
                      canApply={hello.capabilities.methods.includes(application === "codex" ? "skin.apply" : `${application}.apply`)}
                      onSaveParameters={appearance.saveForTheme}
                      onSavedTheme={applyImported}
                      onDraftDirty={onImportDirty}
                      onBusy={onImportBusy}
                      onOperation={onImportOperation}
                      onIntent={onImportIntent}
                      onSaved={onImported}
                      onNotice={onNotice}
                    />
                  </div>

                  {hello.capabilities.methods.includes("themes.importPackage") && (
                    <div className="import-mode-body package-mode-body" hidden={importMode !== "package"}>
                      <PackagePanel
                        client={client}
                        hello={hello}
                        application={application}
                        busy={busy || libraryBusy}
                        visible={page === "import" && importMode === "package"}
                        onBusy={onImportBusy}
                        onOperation={onImportOperation}
                        onSaved={onImported}
                      />
                    </div>
                  )}
                </div>
              )}
            </section>

            <section id="page-console" className="manager-page" aria-labelledby="page-console-title" hidden={page !== "console"}>
              <h2 id="page-console-title" className="visually-hidden" tabIndex={-1}>{tr("控制台")}</h2>
              <div className="content">
                <ThemeLibrary
                  client={client}
                  platform={hello?.platform}
                  application={application}
                  visible={page === "console"}
                  themes={themes}
                  selected={selected}
                  activeThemeId={activeThemeId}
                  loading={loading}
                  busy={!hello || batchBusy || restoreBusy}
                  batchSelected={batchMode ? batchSelectedKeys : undefined}
                  onToggleBatch={toggleBatchTheme}
                  onChoose={theme => { void choose(theme); }}
                  subheader={visibleThemes => (
                    <>
                      {batchProgress ? (
                        <div className="gallery-batch-bar is-running" role="status" aria-live="polite">
                          <div className="gallery-batch-left">
                            <span className="pulse-indicator" aria-hidden="true" />
                            <span className="gallery-batch-status">{msg(batchProgress)}</span>
                          </div>
                          <div className="gallery-batch-actions">
                            <button type="button" className="gallery-action-btn" disabled={batchStopping} onClick={stopBatchDelete}>
                              {tr(batchStopping ? "正在停止…" : "停止后续删除")}
                            </button>
                          </div>
                        </div>
                      ) : batchMode ? (
                        <div className="gallery-batch-bar" role="region" aria-label={tr("选择主题以批量删除")}>
                          <div className="gallery-batch-left">
                            <span className="gallery-batch-count">{tr("已选 {count} 项", { count: batchSelected.size })}</span>
                            <button
                              type="button"
                              className="gallery-action-btn"
                              disabled={!hello || sharedBusy || !visibleThemes.length || visibleThemes.every(theme => batchSelected.has(identity(theme)))}
                              onClick={() => selectVisibleBatch(visibleThemes)}
                            >
                              {tr("全选当前")}
                            </button>
                            <button
                              type="button"
                              className="gallery-action-btn"
                              disabled={!hello || sharedBusy || batchSelected.size === 0}
                              onClick={clearBatchSelection}
                            >
                              {tr("清空选择")}
                            </button>
                          </div>
                          <div className="gallery-batch-actions">
                            <button
                              type="button"
                              className="gallery-action-btn danger"
                              disabled={!client || !hello || disconnected || sharedBusy || batchSelected.size === 0 || batchDeleteUnsupported}
                              onClick={requestBatchDelete}
                            >
                              <TrashIcon />
                              <span>{batchSelected.size > 0 ? tr("删除所选 ({count})", { count: batchSelected.size }) : tr("删除所选")}</span>
                            </button>
                            <button type="button" className="gallery-action-btn" disabled={batchBusy} onClick={exitBatchMode}>
                              {tr("退出多选")}
                            </button>
                          </div>
                        </div>
                      ) : null}

                      {batchSummary && !batchProgress && (() => {
                        const tone = batchSummary.failed > 0 || batchSummary.uncertain ? "danger" : batchSummary.protectedCount > 0 || batchSummary.stopped || batchSummary.cleanupPending ? "warning" : "success";
                        return (
                          <div className={`gallery-batch-result gallery-batch-result--${tone}`} role="status" aria-live="polite">
                            <div className="gallery-batch-result-main">
                              <p className="gallery-batch-result-headline">{msg(batchHeadline(batchSummary))}</p>
                              {batchSummary.items.length > 0 && (
                                <ul className="gallery-batch-result-list">
                                  {batchSummary.items.map(item => (
                                    <li key={item.key}>{msg(uiMessage("{name}：{detail}", { name: item.name, detail: item.detail }))}</li>
                                  ))}
                                </ul>
                              )}
                            </div>
                            <button type="button" className="search-clear-btn batch-result-dismiss" aria-label={tr("关闭提示")} onClick={() => setBatchSummary(null)}>
                              <XIcon />
                            </button>
                          </div>
                        );
                      })()}
                    </>
                  )}
                  commands={
                    <>
                      <button
                        type="button"
                        className="gallery-action-btn"
                        disabled={busy || batchMode || !details || !hello?.capabilities.methods.includes("files.exportPackage")}
                        onClick={() => void original("files.exportPackage")}
                        title={tr("导出主题")}
                      >
                        <DownloadIcon /><span>{tr("导出主题")}</span>
                      </button>
                      <button
                        type="button"
                        className="gallery-action-btn"
                        disabled={!client || !hello?.capabilities.methods.includes("themes.restorePresets") || libraryBusy || busy || loading || batchMode}
                        onClick={() => void restorePresets()}
                        title={tr("恢复内置皮肤")}
                      >
                        <RotateCcwIcon /><span>{tr("恢复内置皮肤")}</span>
                      </button>
                      {(hello?.capabilities.methods.includes("themes.deletePresets") || hello?.capabilities.methods.includes("themes.delete")) && (
                        <button
                          type="button"
                          aria-pressed={batchMode}
                          className={`gallery-action-btn ${batchMode ? "active" : ""}`}
                          disabled={sharedBusy || loading || (!themes.length && !batchMode)}
                          onClick={() => {
                            if (batchMode) exitBatchMode();
                            else { setBatchSummary(null); setBatchMode(true); }
                          }}
                        >
                          <CheckIcon /><span>{tr("批量选择")}</span>
                        </button>
                      )}
                      {!batchMode && details && details.ref.source === "preset" && hello?.capabilities.methods.includes("themes.deletePresets") && (
                        <button
                          type="button"
                          className="gallery-action-btn danger"
                          title={tr("删除内置主题")}
                          disabled={!client || disconnected || sharedBusy}
                          onClick={() => void deleteSelected()}
                        >
                          <TrashIcon /><span>{tr("删除内置主题")}</span>
                        </button>
                      )}
                      {!batchMode && details && details.ref.source === "saved" && hello?.capabilities.methods.includes("themes.delete") && (
                        <button
                          type="button"
                          className="gallery-action-btn danger"
                          title={isCurrentlyApplied(details.ref) ? tr("当前正在使用该主题，请先应用其他主题后再删除。") : tr("删除主题")}
                          disabled={libraryBusy || isCurrentlyApplied(details.ref) || details.availability.delete?.allowed === false}
                          onClick={() => void deleteSelected()}
                        >
                          <TrashIcon /><span>{tr("删除主题")}</span>
                        </button>
                      )}
                    </>
                  }
                />

                {application === "codex" ? (
                  <ThemeDetailsPanel
                    {...detailProps}
                    selectedPreview={themes.find(theme => identity(theme) === selected) ?? null}
                    activeTheme={activeSkin}
                    snapshot={disconnected || !hello || statusError ? null : snapshot}
                    visible={page === "console"}
                    onEdit={() => goPage("settings")}
                    onApply={() => { if (details) void apply(); else if (!selected) void controlRuntime("skin.resume"); }}
                    onControl={method => void controlRuntime(method)}
                    onRefresh={() => { void refreshRuntime(); void load(true); }}
                  />
                ) : (
                  <AppearancePanel
                    target={application}
                    client={client}
                    hello={hello}
                    theme={appearanceTheme}
                    selectedPreview={themes.find(theme => identity(theme) === selected) ?? null}
                    snapshot={disconnected || !hello || appearance.statusError ? null : appearance.snapshot}
                    supported={appearance.supported}
                    busy={busy || !hello}
                    draftDirty={draftDirty}
                    activeTheme={themes.find(theme => theme.ref.source === appearance.snapshot?.theme?.source && theme.ref.id === appearance.snapshot.theme.id) ?? null}
                    visible={page === "console"}
                    onEdit={() => goPage("settings")}
                    onApply={() => {
                      if (!busy) {
                        if (appearanceTheme) void applyTarget(appearanceTheme.ref, appearanceTheme.revision, application, appearanceTheme.storedParameters).catch(() => {});
                        else if (!selected) void controlAppearance(`${application}.resume`);
                      }
                    }}
                    onOriginal={action => void original(action)}
                    onQuickSave={appearance.save}
                    onStartupBusy={appearanceStartupBusy[application]}
                    onControl={method => void controlAppearance(method)}
                    onRefresh={() => { void appearance.refresh(); void load(true); }}
                  />
                )}
              </div>
            </section>

            <section id="page-community" className="manager-page" aria-labelledby="page-community-title" hidden={page !== "community"}>
              <h2 id="page-community-title" className="visually-hidden" tabIndex={-1}>{tr("社区主题库")}</h2>
              {client && hello?.capabilities.methods.includes("community.list") && hello.capabilities.methods.includes("community.preview") ? (
                <CommunityLibrary
                  key={hello.backendSessionId}
                  client={client}
                  visible={page === "community"}
                  busy={busy || libraryBusy || incomingLinks.length > 0 || !!communityRequest}
                  platform={hello.platform}
                  engineVersion={hello.versions.application}
                  activeThemes={currentlyAppliedRefs}
                  application={application}
                  canApply={hello.capabilities.methods.includes(application === "codex" ? "skin.apply" : `${application}.apply`)}
                  downloadUpdate={communityDownload}
                  onDelete={local => void deleteCommunity(local)}
                  onAction={(theme, action) =>
                    setCommunityRequest({
                      id: crypto.randomUUID(),
                      version: theme.id,
                      action,
                      application,
                      compatibility: mergeCommunityCompatibility({ applyCompatible: theme.applyCompatible, platforms: theme.platforms }, theme.compatibility),
                    })
                  }
                />
              ) : (
                <p className="empty">{tr("社区主题库暂不可用，请连接新版管理器后重试。")}</p>
              )}
            </section>

            <section id="page-settings" className="manager-page settings-page" aria-labelledby="page-settings-title" hidden={page !== "settings"}>
              <h2 id="page-settings-title" className="visually-hidden" tabIndex={-1}>{tr("主题设置")}</h2>
              <div className="settings-layout">
                <aside className="theme-selector">
                  <div className="theme-selector-header">
                    <h3>{tr("选择主题")}</h3>
                    <span className="gallery-count-badge">{settingsThemes.length}/{themes.length}</span>
                  </div>

                  <div className="theme-selector-search">
                    <SearchIcon className="theme-search-icon" />
                    <input
                      type="search"
                      aria-label={tr("搜索名称或标签")}
                      placeholder={tr("搜索主题或标签…")}
                      value={settingsFilter}
                      onChange={e => setSettingsFilter(e.target.value)}
                      className="theme-selector-input"
                    />
                    {settingsFilter && (
                      <button
                        type="button"
                        className="search-clear-btn"
                        aria-label={tr("清空搜索")}
                        onClick={() => setSettingsFilter("")}
                      >
                        <XIcon />
                      </button>
                    )}
                  </div>

                  <div className="source-segmented selector-source-tabs" role="group" aria-label={tr("主题来源")}>
                    {([["all", "全部"], ["preset", "内置"], ["saved", "我的"]] as const).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={settingsSource === id}
                        className={`source-chip ${settingsSource === id ? "active" : ""}`}
                        onClick={() => setSettingsSource(id)}
                      >
                        {tr(label)}
                      </button>
                    ))}
                  </div>

                  <div className="theme-selector-list" role="listbox" aria-label={tr("选择主题")}>
                    {settingsThemes.map(theme => {
                      const id = identity(theme);
                      const isSelected = selected === id;
                      const isInUse = activeThemeId === id;
                      const duplicate = themes.filter(other => other.name === theme.name).length > 1;
                      return (
                        <button
                          key={id}
                          type="button"
                          disabled={loading || batchBusy || restoreBusy}
                          role="option"
                          aria-selected={isSelected}
                          className={`theme-selector-item ${isSelected ? "selected" : ""}`}
                          onClick={() => void choose(theme)}
                        >
                          <span className="selector-item-left">
                            <span className={`theme-status-indicator ${isInUse ? "active" : isSelected ? "selected" : ""}`} />
                            <span className="selector-item-name" title={duplicate ? `${theme.name} (${theme.ref.id})` : theme.name}>
                              {theme.name}{duplicate ? ` (${theme.ref.id})` : ""}
                            </span>
                          </span>
                          <span className="selector-item-badge">
                            {theme.mediaKind === "video" ? "▶ " : ""}{theme.ref.source === "preset" ? tr("内置") : tr("我的")}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {application === "codex" && details && !details.availability.update.allowed && (
                    <p className="muted selector-footnote">{tr("当前主题暂时不能编辑。")}</p>
                  )}
                </aside>

                <div className="settings-editor">
                  {application === "codex" ? (
                    <ThemeDetailsPanel {...detailProps} visible={page === "settings"}>
                      {details && hello?.capabilities.methods.includes("themes.update") && (
                        <ThemeEditor
                          key={identity(details)}
                          theme={details}
                          client={client}
                          visible={page === "settings"}
                          busy={busy || !hello || refreshingEditor === selectionSequence.current}
                          canApply={canApply}
                          allowCopy={hello.platform === "macos"}
                          onDirty={onDirty}
                          onSave={saveTheme}
                          onNotice={onNotice}
                        />
                      )}
                    </ThemeDetailsPanel>
                  ) : appearanceTheme ? (
                    <ThemeEditor
                      key={`${application}:${identity(appearanceTheme)}`}
                      theme={appearanceTheme}
                      client={client}
                      visible={page === "settings"}
                      busy={busy || !hello || refreshingEditor === selectionSequence.current}
                      canApply={application === "antigravity" && appearance.supported}
                      application={application}
                      onDirty={onDirty}
                      onNotice={onNotice}
                      onSave={application === "antigravity" ? saveTheme : async patch => {
                        await appearance.save(patch.parameters ?? {});
                      }}
                    />
                  ) : (
                    <section className="inspector modern-inspector-panel">
                      <div className="empty inspector-empty">
                        {appearance.parametersError ? msg(appearance.parametersError) : tr(details && appearance.supported ? "正在读取详情…" : "选择主题")}
                      </div>
                    </section>
                  )}
                </div>
              </div>
            </section>

            <dialog
              ref={utilityDialog}
              className={`utility-panel${utility === "updates" ? " utility-panel--updates" : ""}`}
              onCancel={() => setUtility(null)}
              aria-label={tr(utility === "system" ? "系统与信息" : "软件更新")}
            >
              <div className="utility-content">
                <button type="button" className="utility-close" onClick={() => setUtility(null)}>{tr("关闭")}</button>
                {(utility === "system" || maintenanceBusy) && hello?.platform === "macos" && client && hello.capabilities.methods.includes("desktop.get") && (
                  <div hidden={utility !== "system"}>
                    <SystemPanel
                      client={client}
                      hello={hello}
                      info={desktopInfo}
                      onInfo={onDesktopInfo}
                      disabled={codexBusy || batchBusy || restoreBusy || claude.busy || dsh.busy || dshNext.busy || antigravity.busy || Object.values(startupBusy).some(Boolean) || fileBusy || importBusy || updateBusy}
                      onBusy={onMaintenanceBusy}
                      onConsole={() => { setUtility(null); goPage("console"); }}
                    />
                  </div>
                )}
                <div hidden={utility !== "updates"}>
                  {client && hello?.capabilities.methods.includes("updates.check") && (
                    <UpdatePanel
                      key={hello.backendSessionId}
                      client={client}
                      session={hello.backendSessionId}
                      checkRequest={updateCheck}
                      disabled={codexBusy || batchBusy || restoreBusy || claude.busy || dsh.busy || dshNext.busy || antigravity.busy || Object.values(startupBusy).some(Boolean) || fileBusy || importBusy || maintenanceBusy}
                      onBusy={onUpdateBusy}
                      onAvailable={onUpdateAvailable}
                    />
                  )}
                </div>
              </div>
            </dialog>

            {client && hello?.capabilities.methods.includes("community.inspect") && (
              <CommunityPanel
                client={client}
                hello={hello}
                busy={busy || libraryBusy}
                incoming={incomingLinks[0] ?? null}
                onConsume={consumeLink}
                request={communityRequest}
                onConsumeRequest={consumeCommunityRequest}
                onDownloadState={onCommunityDownload}
                onNotice={onNotice}
                canApply={true}
                onApplyTheme={applyTarget}
                onBusy={onImportBusy}
                onOperation={onImportOperation}
                onIntent={onImportIntent}
                onSaved={onImported}
              />
            )}

            <footer className="message-bar" aria-live="polite">
              <span title={renderedFeedback}>{renderedFeedback || (hello ? "" : runtimeLabel)}</span>
              {client && hello && (
                <QuickImport
                  client={client}
                  hello={hello}
                  request={quickImport}
                  busy={busy || libraryBusy}
                  onBusy={onImportBusy}
                  onOperation={onImportOperation}
                  onIntent={onImportIntent}
                  onSaved={onImported}
                  onNotice={onNotice}
                />
              )}
              {disconnected && (
                <button
                  type="button"
                  onClick={() => {
                    if (!window.confirm(tr("重新连接会丢弃未保存的编辑，是否继续？"))) return;
                    try { reconnectManager(); } catch (error) { setError(message(error)); }
                  }}
                >
                  {tr("重新连接")}
                </button>
              )}
              {application === "codex" && (operationError || operation?.state === "indeterminate") && operationId && (
                <button type="button" disabled={codexOperationBusy} onClick={() => setOperationRead(value => value + 1)}>{tr("核对结果")}</button>
              )}
              {application !== "codex" && (appearance.operationError || appearance.operation?.state === "indeterminate") && (
                <button type="button" disabled={appearance.busy} onClick={appearance.checkResult}>{tr("核对结果")}</button>
              )}
              {application === "codex" && !busy && runtimeUpgradeReady && (
                <button type="button" onClick={() => void controlRuntime("runtime.upgrade")}>{tr("升级皮肤运行时")}</button>
              )}
            </footer>
          </div>
        </main>
      </div>
      </NativeAppearanceContext.Provider>
    </LanguageContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
