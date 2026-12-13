/* global jsyaml */
"use strict";

(() => {
  const VALIDATION_OWNER = "yaml-notes";
  const YAML_LANGUAGE_ID = "yaml-notes";
  const RAIL_PREF_KEY = "yamlNotes.railCollapsed";
  const DRAWER_PREF_KEY = "yamlNotes.drawerOpen";
  // Time from the last edit until saving. Short so other devices (the iOS app) see an edit soon.
  // Typing is not overwritten by sync: reloads from the Vault wait while an edit is unsaved
  const SAVE_DELAY = 2000;
  const VALIDATION_DELAY = 320;
  const { t } = NT.i18n;
  const notesStore = NT.notesStore;
  const DEFAULT_DOC_TITLE = notesStore.DEFAULT_DOC_TITLE;

  const $ = (id) => document.getElementById(id);

  const els = {
    app: $("app"),
    docRail: $("doc-rail"),
    docSearch: $("doc-search"),
    docList: $("doc-list"),
    railEmpty: $("rail-empty"),
    newDoc: $("new-doc"),
    emptyNewDoc: $("empty-new-doc"),
    appVersion: $("app-version"),
    vaultStatus: $("vault-status"),
    vaultStatusText: $("vault-status-text"),
    vaultReconnect: $("vault-reconnect"),
    loadError: $("load-error"),
    workspaceFallback: $("workspace-fallback"),
    loadErrorReload: $("load-error-reload"),
    saveExport: $("save-export"),
    openInTab: $("open-in-tab"),
    lockDialog: $("lock-dialog"),
    lockReload: $("lock-reload"),
    lockUnsaved: $("lock-unsaved"),
    lockExport: $("lock-export"),
    openHelp: $("open-help"),
    editModeRow: $("edit-mode-row"),
    editMode: $("edit-mode"),
    openSettings: $("open-settings"),
    docLayout: $("doc-layout"),
    noDoc: $("no-doc"),
    noDocTitle: $("no-doc-title"),
    noDocText: $("no-doc-text"),
    emptyNewDocLabel: $("empty-new-doc-label"),
    toggleRail: $("toggle-rail"),
    drawerClose: $("drawer-close"),
    drawerScrim: $("drawer-scrim"),
    workspace: $("workspace"),
    docTitle: $("doc-title"),
    saveStatus: $("save-status"),
    saveAnnouncement: $("save-announcement"),
    saveDetails: $("save-details"),
    saveDetailsState: $("save-details-state"),
    saveDetailsChange: $("save-details-change"),
    saveDetailsAi: $("save-details-ai"),
    saveDetailsLocation: $("save-details-location"),
    saveDetailsError: $("save-details-error"),
    tabs: $("tabs"),
    addTab: $("add-tab"),
    editorPanel: $("editor-panel"),
    editorHost: $("editor"),
    editorLoading: $("editor-loading"),
    editorError: $("editor-error"),
    reloadPage: $("reload-page"),
    documentStats: $("document-stats"),
    problems: $("problems"),
    problemsButton: $("problems-button"),
    problemsCount: $("problems-count"),
    problemsPanel: $("problems-panel"),
    problemsEmpty: $("problems-empty"),
    problemsList: $("problems-list"),
    snackbar: $("snackbar"),
    snackbarText: $("snackbar-text"),
    snackbarAction: $("snackbar-action"),
    contextMenu: $("context-menu"),
    confirmDialog: $("confirm-dialog"),
    confirmText: $("confirm-text"),
    renameDialog: $("rename-dialog"),
    renameTitle: $("rename-title"),
    renameLabel: $("rename-label"),
    renameInput: $("rename-input"),
    helpDialog: $("help-dialog"),
  };

  // YAML error count and list (ui/problems.js). The editor is created later, so it is fetched lazily via getEditor
  const problemsPanel = NT.problems.create({
    els: {
      problems: els.problems,
      problemsButton: els.problemsButton,
      problemsCount: els.problemsCount,
      problemsPanel: els.problemsPanel,
      problemsEmpty: els.problemsEmpty,
      problemsList: els.problemsList,
    },
    t,
    getEditor: () => editor,
  });

  // Menu (ui/menu.js). Item contents are built here; opening, positioning, and key handling are delegated.
  // icon is a function declaration, so it is usable here through hoisting
  const menu = NT.menu.create({ menu: els.contextMenu, icon, t });

  const compactQuery = window.matchMedia("(max-width: 839px)");
  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const relativeFormatter = new Intl.RelativeTimeFormat(t("locale.short"), {
    numeric: "auto",
  });
  const wordSegmenter = new Intl.Segmenter(t("locale.short"), { granularity: "word" });
  const uiFont = getComputedStyle(document.documentElement)
    .getPropertyValue("--font-ui")
    .replace(/\s+/g, " ")
    .trim();

  // ---------- State (mutable variables are collected here) ----------

  // Note being edited
  let state = { documents: [], activeDocumentId: null };
  let monaco = null;
  let editor = null;
  let yamlModuleRef = null;

  const models = new Map();
  const viewStates = new Map();

  let currentModelTabId = null;
  let revision = 0;
  let savedRevision = 0;
  let lastDeletedTab = null;
  let pendingDeleteDocId = null;
  let pendingRename = null;
  let titleEditStart = "";
  // updatedAt when title editing started. Kept so Esc restores the sort order along with the title
  let titleEditStartUpdatedAt = 0;

  // Timers and notifications
  let saveTimer = null;
  let validationTimer = null;
  let snackbarTimer = null;
  let snackbarActionHandler = null;
  let deleteUndoTimer = null;

  // Saving
  let saveInFlight = false;
  let saveRequested = false;
  let saveWaiters = [];
  // Load/save failure (AppError). null means normal
  let loadError = null;
  let lastSaveError = null;
  // Why the folder refused the last save although the host is connected ("" when none)
  let saveHostReason = "";
  let notifiedHostReason = "";
  let saveBlocked = false;
  let saveRetryPaused = false;

  // Screen
  let railCollapsed = false;
  // The drawer's last chosen state on a narrow screen. Kept while the drawer is
  // closed for a moment (opening a document, going wide)
  let preferredDrawerOpen = false;

  // Sync with the folder
  const vaultClient = globalThis.YamlNotesVault;
  let vaultMode = false;
  let vaultRoot = "";
  let vaultHashes = {};
  let vaultDocIds = [];
  // The folder's titles and tab order as of the last sync (sent so the host can
  // tell what the editor changed from what the AI changed), and the hashes of
  // content submitted in saves whose outcome is unknown (lib/vault-sync.js)
  let vaultStructure = null;
  let vaultAltHashes = {};
  let vaultImported = false;
  // Whether the folder was reachable at startup (if not, the browser copy is opened when there is one from earlier use)
  let vaultReachableAtStart = false;
  // Changes that could not be written to the folder exist only in the browser copy (lib/vault-sync.js)
  let vaultDirty = false;
  let vaultRetryTimer = null;
  let vaultRetryAttempt = 0;
  let mirrorQueue = Promise.resolve();
  let applyingRemote = false;
  let remotePending = false;
  let vaultLoadInProgress = false;
  let vaultReloadTimer = null;
  // While the save location is switching, change notifications do not trigger a reload.
  // The counter advances on every switch so load results that straddle a switch are discarded
  let vaultLocationChanging = false;
  let vaultLocationRevision = 0;

  // Surface (tab / side panel) and the write lock
  let readOnlyMode = false;
  // View mode (Android build only). The body cannot be edited and tapping does not raise the keyboard.
  // Saving is not stopped (this is distinct from readOnlyMode). Every launch starts in view mode
  const viewModeAvailable = Boolean(globalThis.SymplHost);
  let viewMode = viewModeAvailable;
  let stateLoaded = false;
  let editorLock = null;
  let currentTabId = null;
  const hasRuntime = typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);

  // Cross-tab search (ui/tab-search.js)
  // Settings (automatic input conversion). Values in chrome.storage.local, UI in ui/settings.js
  const settings = NT.settingsUi.create({
    reportError: NT.reportError,
    vault: { status: vaultConnectionStatus, check: checkVaultConnection },
  });

  // Drag and multi-select of drawer tabs (ui/rail-drag.js)
  const railDrag = NT.railDrag.create({
    list: els.docList,
    isBlocked: () => readOnlyMode || saveBlocked,
    moveTabs: (tabIds, docId, beforeTabId) => moveRailTabs(tabIds, docId, beforeTabId),
    reportError: NT.reportError,
  });

  // Drag of tabs in the strip (ui/tab-drag.js)
  const tabDrag = NT.tabDrag.create({
    strip: els.tabs,
    canDrag: () => {
      const doc = getActiveDoc();
      return Boolean(doc && doc.tabs.length >= 2);
    },
    commitOrder: (tabId, order) => commitTabOrder(tabId, order),
    rerender: renderTabs,
    reportError: NT.reportError,
  });

  const tabSearch = NT.tabSearch.create({
    getActiveDoc: () => getActiveDoc(),
    getActiveTab: () => getActiveTab(),
    setActiveTab: (tabId, options) => setActiveTab(tabId, options),
    getEditor: () => editor,
    getMonaco: () => monaco,
    getModel: (tabId) => models.get(tabId),
    isImeKey: (event) => isImeKey(event),
    isFindBlocked: () =>
      anyDialogOpen() || menu.isOpen() ||
      !getActiveDoc() || els.docLayout.hidden,
    closeDrawerForFind: () => {
      if (compactQuery.matches && isDrawerOpen()) {
        closeDrawer({ restoreFocus: false });
      }
    },
  });

  try {
    railCollapsed =
      globalThis.localStorage?.getItem(RAIL_PREF_KEY) === "1";
    preferredDrawerOpen =
      globalThis.localStorage?.getItem(DRAWER_PREF_KEY) === "1";
  } catch (error) {
    // Works with default state even if the setting cannot be read
    NT.reportError(error, { boundary: "editor.settings.layout", level: "warn" });
  }

  /* ---------- Helpers ---------- */

  // Run async work without waiting. Unexpected rejections are routed to reportError too
  function runInBackground(promise, boundary) {
    promise.catch((error) => NT.reportError(error, { boundary }));
  }

  /* ---------- Error surface ---------- */

  // Settings and image failures are separate from note saving, so they are not shown in the snackbar
  // The browser copy (editor.mirror) loses nothing if it fails once the folder save has succeeded
  const QUIET_BOUNDARIES = ["editor.settings", "editor.images", "editor.mirror"];

  // Bind describeError actions to the actual operations
  function runErrorAction(actionId) {
    if (actionId === "retry") runInBackground(saveNow(), "editor.save");
    else if (actionId === "export") exportActiveTab();
    else if (actionId === "reconnect") runInBackground(reconnectVault(), "editor.vault");
    else if (actionId === "reload") location.reload();
  }

  function showErrorSnackbar(appError) {
    const copy = NT.ui.describeError(appError);
    const actionId = copy.actions[0];
    showSnackbar(
      `${copy.title}。${copy.body}`,
      actionId ? NT.ui.ACTION_LABELS[actionId] : "",
      actionId ? () => runErrorAction(actionId) : null,
      15000
    );
  }

  function handleReportedError(appError, { level } = {}) {
    // Load failures are shown in full by #load-error
    if (appError.code === NT.ErrorCode.STORAGE_READ) return;
    if (!NT.ui.shouldNotify(appError, { level, quietBoundaries: QUIET_BOUNDARIES })) {
      return;
    }
    showErrorSnackbar(appError);
  }

  // Expected internal Monaco cancellations (e.g. discarding word highlights) are not reported.
  NT.installGlobalHandlers(window, "editor", { ignore: NT.isMonacoCancellation });
  NT.onError(handleReportedError);

  function exportActiveTab() {
    captureActiveContent();
    const doc = getActiveDoc();
    const tab = getActiveTab(doc);
    if (!tab) {
      showSnackbar(t("save.exportNothing"));
      return;
    }
    NT.ui.downloadText(NT.ui.exportFilename(doc.title, tab.title), tab.content);
    showSnackbar(t("save.exported", { title: tab.title }));
  }

  // Folder connection shown in the settings' "Connect with AI" section
  function vaultConnectionStatus() {
    if (!vaultMode) return { mode: "local", root: "" };
    return { mode: els.vaultStatus.dataset.state === "vault" ? "vault" : "error", root: vaultRoot };
  }

  // The settings' "Check connection". Pressed after npx sympl-host setup. Chrome re-reads the
  // registration on every connection, so the extension need not be reinstalled. If the folder
  // was not in use, reload the screen after connecting so the startup steps (moving browser notes into the folder) run
  async function checkVaultConnection() {
    if (!vaultClient) {
      return { ok: false, error: new Error(t("app.surfaceNoHost")) };
    }
    if (vaultMode) {
      const result = await reconnectVault({ quiet: true });
      return result?.ok ? { ok: true, root: vaultRoot } : { ok: false, error: result?.error };
    }
    const result = await vaultClient.reconnect();
    if (!result.ok) return { ok: false, error: result.error };
    // Write the draft to the browser before reloading
    if (saveTimer) await saveNow();
    setTimeout(() => location.reload(), 1500);
    return { ok: true, root: result.value?.root || "", reload: true };
  }

  // quiet: automatic retry. Do not notify on failure; schedule the next retry
  // Returns { ok, error } (does nothing if another screen is editing)
  async function reconnectVault({ quiet = false } = {}) {
    if (!vaultClient || readOnlyMode) return null;
    clearTimeout(vaultRetryTimer);
    vaultRetryTimer = null;
    els.vaultReconnect.disabled = true;
    try {
      const result = await vaultClient.reconnect();
      if (!result.ok) {
        NT.reportError(result.error, { boundary: "editor.vault", level: quiet ? "debug" : "warn" });
        updateVaultStatus("error");
        scheduleVaultRetry();
        return { ok: false, error: result.error };
      }
      vaultRoot = result.value?.root || vaultRoot;
      vaultMode = true;
      vaultRetryAttempt = 0;
      updateVaultStatus("vault");
      if (!quiet) showSnackbar(t("save.reconnected"));
      // Send changes that exist only in the browser copy through the usual reconciliation (conflict copies)
      if (vaultDirty || lastSaveError !== null || revision !== savedRevision) {
        await saveNow();
      }
      // Load what the AI or others added to the folder while disconnected
      if (!vaultDirty && revision === savedRevision) await reloadFromVault();
      // Upload images pasted while the folder was unreachable
      runInBackground(imageZones.syncPendingImages(), "editor.images");
      return { ok: true };
    } finally {
      els.vaultReconnect.disabled = false;
    }
  }

  function scheduleVaultRetry() {
    if (vaultRetryTimer || !vaultMode || readOnlyMode) return;
    const delay = NT.vaultSync.retryDelay(vaultRetryAttempt);
    vaultRetryAttempt += 1;
    vaultRetryTimer = setTimeout(() => {
      vaultRetryTimer = null;
      runInBackground(reconnectVault({ quiet: true }), "editor.vault");
    }, delay);
  }

  // Retry immediately when returning to the screen or reconnecting to the network
  function retryVaultNow() {
    if (!vaultMode || readOnlyMode || !vaultRetryTimer) return;
    runInBackground(reconnectVault({ quiet: true }), "editor.vault");
  }

  // Mirror the notes and the folder reconciliation baseline to the browser. unsynced: keep
  // changes that could not be written to the folder. Writes go through one queue so the order never swaps
  function mirrorToBrowser(unsynced) {
    if (!vaultMode || readOnlyMode) return Promise.resolve();
    const snapshot = JSON.parse(JSON.stringify(state));
    const record = {
      root: vaultRoot,
      hashes: { ...vaultHashes },
      docIds: [...vaultDocIds],
      unsynced,
      structure: vaultStructure,
      altHashes: { ...vaultAltHashes },
    };
    const run = mirrorQueue.then(async () => {
      const saved = await notesStore.save(snapshot);
      if (!saved.ok) throw saved.error;
      const written = await NT.vaultSync.writeRecord(NT.storage, record);
      if (!written.ok) throw written.error;
    });
    // Failures are reported by the caller. The queue is not stopped; the next write proceeds
    mirrorQueue = run.catch((error) =>
      NT.reportError(error, { boundary: "editor.mirror", level: "debug" })
    );
    return run;
  }

  function now() {
    return Date.now();
  }

  const createId = notesStore.createId;

  function relativeTime(timestamp) {
    const diff = timestamp - now();
    const absolute = Math.abs(diff);

    if (absolute < 60_000) return t("time.justNow");
    if (absolute < 3_600_000) {
      return relativeFormatter.format(Math.round(diff / 60_000), "minute");
    }
    if (absolute < 86_400_000) {
      return relativeFormatter.format(Math.round(diff / 3_600_000), "hour");
    }
    if (absolute < 2_592_000_000) {
      return relativeFormatter.format(Math.round(diff / 86_400_000), "day");
    }

    return new Intl.DateTimeFormat(t("locale.intl"), {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(new Date(timestamp));
  }

  function icon(name, className = "icon") {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", className);
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#i-${name}`);
    svg.append(use);
    return svg;
  }

  // Keys during IME composition (Enter to commit, Esc to cancel). Not used for field operations.
  // keyCode 229 covers environments where isComposing is false on the keydown right after committing
  function isImeKey(event) {
    return event.isComposing || event.keyCode === 229;
  }

  function isTextEntryTarget(target) {
    if (!(target instanceof Element)) return false;
    return Boolean(
      target.closest(
        'input, textarea, select, [contenteditable="true"], .monaco-editor'
      )
    );
  }

  function anyDialogOpen() {
    return Boolean(document.querySelector("dialog[open]"));
  }

  /* ---------- Data ---------- */

  const createTab = notesStore.createTab;

  function nextDocumentTitle() {
    const base = DEFAULT_DOC_TITLE;
    const titles = new Set(state.documents.map((doc) => doc.title));
    if (!titles.has(base)) return base;
    let index = 2;
    while (titles.has(`${base} ${index}`)) index += 1;
    return `${base} ${index}`;
  }

  function nextTabNumber(doc) {
    const titles = new Set(doc.tabs.map((tab) => tab.title));
    let index = doc.tabs.length + 1;
    while (titles.has(t("tab.defaultTitle", { number: index }))) index += 1;
    return index;
  }

  function createDocument() {
    const timestamp = now();
    const tab = createTab(1);
    return {
      id: createId("doc"),
      title: nextDocumentTitle(),
      tabs: [tab],
      activeTabId: tab.id,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  const normalizeState = notesStore.normalizeState;

  async function loadChromeState() {
    const result = await notesStore.load();
    if (result.ok) return result.value;
    loadError = NT.reportError(result.error, { boundary: "editor.load" });
    return normalizeState(null);
  }

  async function loadState() {
    if (!vaultClient) return loadChromeState();

    // The browser copy is read every time. notesStore writes diffs against what was read here
    const mirror = await loadChromeState();
    const recordRead = await NT.vaultSync.readRecord(NT.storage);
    if (!recordRead.ok) {
      NT.reportError(recordRead.error, { boundary: "editor.vault", level: "warn" });
    }
    const record = recordRead.ok ? recordRead.value : null;

    let vault = null;
    try {
      const hello = await vaultClient.init();
      if (hello.ok) {
        const loadedResult = await vaultClient.load();
        if (!loadedResult.ok) throw loadedResult.error;
        const loaded = loadedResult.value;
        vault = {
          state: normalizeState(loaded?.state),
          hashes: loaded?.hashes || {},
          docIds: loaded?.baseDocIds || [],
          root: hello.value.root || "",
        };
      } else if (record) {
        // The folder in use is unreachable. Open the browser copy and keep retrying
        NT.reportError(hello.error, { boundary: "editor.vault", level: "warn" });
      } else {
        // sympl-host is optional. If it was never used this is not an error, so nothing is reported
        console.info("Sympl: Vault is not available", hello.error?.message || "");
      }
    } catch (error) {
      NT.reportError(error, { boundary: "editor.vault", level: "warn" });
    }

    const plan = NT.vaultSync.planStartup({
      vault,
      mirror,
      record,
      recordUnreadable: !recordRead.ok,
    });
    if (plan.use === "browser") return mirror;
    // The browser copy failed to load and there is no folder: keep saving blocked so an empty copy does not overwrite it
    if (!vault && loadError !== null) return mirror;

    vaultMode = true;
    vaultReachableAtStart = Boolean(vault);
    vaultRoot = vault?.root || record?.root || "";
    vaultDirty = plan.dirty;

    if (vault && loadError !== null && vault.state.documents.length === 0) {
      // The folder works, so the screen opens, but browser notes have not been moved.
      // loadError is cleared below, so notify the user here
      showSnackbar(
        t("save.localNotMoved"),
        "",
        null,
        15000
      );
    }
    if (vault) loadError = null;

    if (plan.use === "import") {
      try {
        const importedResult = await vaultClient.importState(mirror);
        if (!importedResult.ok) throw importedResult.error;
        const imported = importedResult.value;
        vaultHashes = imported?.hashes || {};
        vaultDocIds = imported?.baseDocIds || [];
        vaultImported = true;
        const importedState = normalizeState(imported?.state);
        vaultStructure = NT.vaultSync.structureFromState(importedState);
        vaultAltHashes = {};
        return importedState;
      } catch (error) {
        NT.reportError(error, { boundary: "editor.vault", level: "warn" });
        vaultReachableAtStart = false;
        vaultDirty = false;
        return mirror;
      }
    }

    vaultHashes = plan.hashes;
    vaultDocIds = plan.docIds;
    vaultStructure = plan.structure;
    vaultAltHashes = plan.altHashes;
    return plan.use === "vault" ? NT.vaultSync.keepLocalSelection(vault.state, mirror) : mirror;
  }

  // stateName: local (browser) / vault (folder on the PC) / error (cannot connect to the folder)
  function updateVaultStatus(stateName = vaultMode ? "vault" : "local") {
    els.vaultStatus.dataset.state = stateName;
    els.saveStatus.dataset.vault = stateName;
    renderSaveStatus();
    settings.refreshConnection();
  }

  /* ---------- Save location (iCloud Drive etc.) ---------- */

  const locationDialog = NT.locationDialog.create({
    vaultClient,
    isReadOnly: () => readOnlyMode,
    isVaultUsable: () => vaultMode || vaultClient?.isAvailable?.(),
    holdVaultWatch,
    releaseVaultWatch,
    prepareLocationSwitch,
    adoptLocation,
    runInBackground,
    showSnackbar,
    showErrorSnackbar,
  });

  // Do not reload on old-Vault change notifications during a switch
  function holdVaultWatch() {
    vaultLocationChanging = true;
    vaultLocationRevision += 1;
    clearTimeout(vaultReloadTimer);
    vaultReloadTimer = null;
  }

  // The switch finished (including failure). Reload if a notification arrived meanwhile
  function releaseVaultWatch() {
    vaultLocationChanging = false;
    if (remotePending) handleVaultChanged();
  }

  // Send the current notes to the folder. Returns false if unsent changes remain
  async function prepareLocationSwitch() {
    captureActiveContent();
    if (revision !== savedRevision || vaultDirty) {
      await saveNow();
      // Even changes only kept in the browser (unsynced) must reach the current folder before switching.
      // Switching replaces the mirror with the contents of the new location
      if (revision !== savedRevision || vaultDirty) return false;
    }
    return true;
  }

  /* Load the new save location. If it is empty, import the current notes.
   * If the location already has notes, the host returns CONFLICT and stops the switch. */
  async function adoptLocation(info) {
    vaultRoot = info?.root || vaultRoot;
    vaultMode = true;

    const loadedResult = await vaultClient.load();
    if (!loadedResult.ok) throw loadedResult.error;
    const loaded = loadedResult.value;
    let next = normalizeState(loaded?.state);
    let hashes = loaded?.hashes || {};
    let docIds = loaded?.baseDocIds || [];

    if (next.documents.length === 0 && state.documents.length > 0) {
      const importedResult = await vaultClient.importState(state);
      if (!importedResult.ok) throw importedResult.error;
      const imported = importedResult.value;
      next = normalizeState(imported?.state);
      hashes = imported?.hashes || {};
      docIds = imported?.baseDocIds || [];
    }

    adoptVaultState(next, hashes, docIds);
    updateVaultStatus("vault");
    runInBackground(imageZones.syncPendingImages(), "editor.images");
  }

  /* Apply loaded state to the screen. Shared by save-location switches and
   * reloads after external changes. preserveTabs: on external-change reloads,
   * keep which tab was open from this screen (the folder value can be stale) */
  function adoptVaultState(next, hashes, docIds, { preserveTabs = false } = {}) {
    const previousDocId = state.activeDocumentId;
    const previousTabs = preserveTabs
      ? new Map(state.documents.map((doc) => [doc.id, doc.activeTabId]))
      : null;
    const nextTabIds = new Set(
      next.documents.flatMap((doc) => doc.tabs.map((tab) => tab.id))
    );

    for (const doc of state.documents) {
      for (const tab of doc.tabs) {
        if (!nextTabIds.has(tab.id)) disposeTabModel(tab.id);
      }
    }

    for (const doc of next.documents) {
      const previousTab = previousTabs?.get(doc.id);
      if (previousTab && doc.tabs.some((tab) => tab.id === previousTab)) {
        doc.activeTabId = previousTab;
      }
      for (const tab of doc.tabs) {
        replaceModelValue(models.get(tab.id), tab.content);
      }
    }

    state = next;
    vaultHashes = hashes;
    vaultDocIds = docIds;
    vaultStructure = NT.vaultSync.structureFromState(next);
    vaultAltHashes = {};

    if (state.documents.some((doc) => doc.id === previousDocId)) {
      state.activeDocumentId = previousDocId;
    } else if (
      !state.documents.some((doc) => doc.id === state.activeDocumentId)
    ) {
      state.activeDocumentId = sortedDocuments()[0]?.id ?? null;
    }

    const activeDoc = getActiveDoc();
    if (activeDoc) ensureActiveTab(activeDoc);

    revision += 1;
    savedRevision = revision;
    vaultDirty = false;
    renderRail({ immediate: !preserveTabs });
    renderWorkspace();
    applyView();
    setSaveStatus("saved");
    runInBackground(mirrorToBrowser(false), "editor.mirror");
  }

  // Put externally supplied content into the model. setValue resets the cursor to the start,
  // so for the visible model save and restore the selection and scroll position
  function replaceModelValue(model, content) {
    if (!model || model.isDisposed() || model.getValue() === content) return;
    const visible = editor?.getModel() === model;
    const viewState = visible ? editor.saveViewState() : null;
    applyingRemote = true;
    try {
      model.setValue(content);
    } finally {
      applyingRemote = false;
    }
    if (viewState) editor.restoreViewState(viewState);
  }

  // Apply a folder save result to the notes. state and vaultHashes are updated by
  // NT.vaultSync.applySaveResult; here it is applied to models and the screen.
  // submitted: content at send time. Typing done after sending is not overwritten or deleted
  function applyVaultSaveResult(result, submitted) {
    const effects = NT.vaultSync.applySaveResult(state, vaultHashes, result, {
      createId,
      now,
      submitted,
    });

    const disposed = new Set(effects.disposedTabIds);
    for (const tabId of disposed) disposeTabModel(tabId);
    // Tabs deleted by the same result already have their models disposed, so skip them
    for (const tabId of effects.contentChanged) {
      if (disposed.has(tabId)) continue;
      const model = models.get(tabId);
      if (!model || model.isDisposed()) continue;
      const tab = findTabById(tabId)?.tab;
      if (!tab) continue;
      replaceModelValue(model, tab.content);
      if (editor?.getModel() === model) {
        scheduleValidation(model);
        imageZones.schedule();
      }
    }

    if (effects.changed) {
      revision += 1;
      renderRail();
      renderWorkspace();
      applyView();
      if (effects.conflictCount > 0) {
        showSnackbar(
          t("save.conflictCopied"),
          "",
          null,
          9000
        );
      }
    }

    return effects.changed;
  }

  // Reload is allowed when: no changes are unsent to the folder and no save-location switch is in progress
  function canReloadFromVault() {
    return vaultMode && stateLoaded && !readOnlyMode && !vaultLocationChanging &&
      !vaultLoadInProgress && !vaultDirty && !saveInFlight && revision === savedRevision;
  }

  async function reloadFromVault() {
    if (!canReloadFromVault()) return;

    vaultLoadInProgress = true;
    remotePending = false;
    const startRevision = revision;
    const locationRevision = vaultLocationRevision;
    try {
      const loadedResult = await vaultClient.load();
      // If the save location changed while waiting, do not use the old folder's contents
      if (locationRevision !== vaultLocationRevision || readOnlyMode) return;
      if (!loadedResult.ok) throw loadedResult.error;
      const loaded = loadedResult.value;
      // If text was typed while waiting for the load, do not overwrite it with old content.
      // Reconcile with the Vault on the next save, then load again
      if (revision !== startRevision || revision !== savedRevision || saveInFlight || vaultDirty) {
        remotePending = true;
        if (!saveTimer && !saveInFlight) scheduleSave();
        return;
      }
      const next = normalizeState(loaded?.state);
      vaultRoot = loaded?.root || vaultRoot;
      adoptVaultState(next, loaded?.hashes || {}, loaded?.baseDocIds || [], { preserveTabs: true });
      updateVaultStatus("vault");
    } catch (error) {
      if (locationRevision !== vaultLocationRevision || readOnlyMode) return;
      NT.reportError(error, { boundary: "editor.vault", level: "warn" });
      updateVaultStatus("error");
    } finally {
      vaultLoadInProgress = false;
      // For notifications that arrived during the load
      if (remotePending) handleVaultChanged();
    }
  }

  // Folder change notification. When a reload is not possible right away, keep it in remotePending
  // and come back here after saving, switching, or loading finishes
  function handleVaultChanged() {
    if (readOnlyMode) return;
    remotePending = true;
    if (!canReloadFromVault()) return;

    clearTimeout(vaultReloadTimer);
    vaultReloadTimer = setTimeout(() => {
      vaultReloadTimer = null;
      runInBackground(reloadFromVault(), "editor.vault");
    }, 250);
  }

  function getActiveDoc() {
    return (
      state.documents.find((doc) => doc.id === state.activeDocumentId) ?? null
    );
  }

  function getActiveTab(doc = getActiveDoc()) {
    if (!doc) return null;
    return (
      doc.tabs.find((tab) => tab.id === doc.activeTabId) ?? doc.tabs[0] ?? null
    );
  }

  function ensureActiveTab(doc) {
    if (!doc) return null;
    if (doc.tabs.length === 0) doc.tabs.push(createTab(1));
    if (!doc.tabs.some((tab) => tab.id === doc.activeTabId)) {
      doc.activeTabId = doc.tabs[0].id;
    }
    return getActiveTab(doc);
  }

  function sortedDocuments() {
    return [...state.documents].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function findTabById(tabId) {
    for (const doc of state.documents) {
      const tab = doc.tabs.find((candidate) => candidate.id === tabId);
      if (tab) return { doc, tab };
    }
    return null;
  }

  /* ---------- Pasted images (ui/image-zones.js) ---------- */

  const imageZones = NT.imageZones.create({
    getEditor: () => editor,
    getMonaco: () => monaco,
    getTabId: () => currentModelTabId,
    isReadOnly: () => readOnlyMode,
    host: els.editorHost,
    vaultClient,
    now,
    showSnackbar,
    icon,
    isImeKey,
    runInBackground,
    reportError: NT.reportError,
  });

  /* ---------- Save ---------- */

  function setSaveStatus(statusName) {
    els.saveStatus.dataset.state = statusName;
    // While saving is impossible, always offer a way to keep a local copy
    els.saveExport.hidden = !(statusName === "error" && loadError === null);
    renderSaveStatus();
  }

  function renderSaveStatus() {
    const labels = {
      saved: t("save.saved"),
      pending: t("save.pending"),
      saving: t("save.saving"),
      unsynced: t("save.unsynced"),
      error: t("save.error"),
    };
    const stateName = els.saveStatus.dataset.state;
    const connection = els.saveStatus.dataset.vault;
    // Even when the folder is unreachable, a successful browser copy is not a save failure
    const indicatorState =
      stateName === "saved" && connection === "error" ? "unsynced" : stateName;
    els.saveStatus.dataset.save = indicatorState;
    els.vaultStatus.dataset.save = indicatorState;
    // Sync arrows when saving to the folder, a floppy disk when only in the browser
    const iconName = connection === "vault" || connection === "error" ? "sync" : "disk";
    els.saveStatus.dataset.icon = iconName;
    els.vaultStatus.dataset.icon = iconName;
    // Even when writing finished, say so if the folder is unreachable
    const label =
      connection === "error" && stateName === "saved"
        ? t("save.folderUnreachable")
        : labels[stateName];
    els.vaultStatusText.textContent = label;
    els.saveStatus.setAttribute("aria-label", label);
    els.saveStatus.title = label;
    if (els.saveAnnouncement.textContent !== label) {
      els.saveAnnouncement.textContent = label;
    }
    if (!els.saveDetails.open) return;
    els.saveDetailsState.textContent = label;
    els.saveDetailsLocation.textContent = vaultMode && vaultRoot ? vaultRoot : t("save.thisBrowser");
    els.saveDetailsError.textContent =
      lastSaveError?.message ||
      saveHostReason ||
      (vaultDirty
        ? t("save.keptInBrowser")
        : "");
    els.saveDetailsError.hidden = !els.saveDetailsError.textContent;
    els.vaultReconnect.hidden = connection !== "error";
    // The save location can be changed only when connected to sympl-host
    els.saveDetailsChange.hidden = connection !== "vault" || readOnlyMode;
    // When saving only in the browser, point to how to install sympl-host
    els.saveDetailsAi.hidden = connection !== "local";
  }

  function openSaveDetails() {
    els.saveDetails.showModal();
    renderSaveStatus();
  }

  function captureActiveContent() {
    if (!editor) return;
    const doc = getActiveDoc();
    const tab = getActiveTab(doc);
    if (!tab || currentModelTabId !== tab.id) return;
    const model = editor.getModel();
    if (!model) return;
    const value = model.getValue();
    if (tab.content !== value) tab.content = value;
  }

  // Common steps after modifying notes. Count the change as needing a save and schedule it.
  // touch: if the change affects list order (newest first), advance updatedAt on doc and tab.
  // Switching tabs or documents is not an edit, so touch: false
  function markChanged({ doc = null, tab = null, touch = true } = {}) {
    if (touch) {
      const timestamp = now();
      if (doc) doc.updatedAt = timestamp;
      if (tab) tab.updatedAt = timestamp;
    }
    revision += 1;
    scheduleSave();
  }

  function scheduleSave() {
    if (saveBlocked || readOnlyMode) return;
    saveRetryPaused = false;
    setSaveStatus("pending");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      runInBackground(saveNow(), "editor.save");
    }, SAVE_DELAY);
  }

  async function saveToVault() {
    // Keep the content at send time. Typing done while the save is pending is not overwritten by the result
    const submitted = NT.vaultSync.submittedSnapshot(state, vaultHashes);
    // postMessage serializes at call time, so state can be passed directly
    const saveResult = await vaultClient.save(
      state,
      { ...submitted.hashes },
      [...vaultDocIds],
      { baseStructure: vaultStructure, altHashes: vaultAltHashes }
    );
    if (!saveResult.ok) {
      // No reply from the host (timeout, disconnect): the save may still have
      // been written. Remember what was submitted so that the next save does not
      // take it for someone else's edit
      if (!saveResult.error?.hostCode) await rememberSubmittedHashes(submitted);
      throw saveResult.error;
    }
    const result = saveResult.value;
    // Do not include hashes of tabs the editor does not know (added by the AI) in the base.
    // Including them would make the next save mistake them for "deleted by the editor".
    // If such tabs exist, reload after saving to show them on screen
    const saved = NT.vaultSync.savedHashes(state, result?.hashes, submitted);
    vaultHashes = saved.hashes;
    if (saved.unknown) remotePending = true;
    applyVaultSaveResult(result, submitted);
    vaultDocIds = submitted.docIds;
    vaultAltHashes = {};
    if (result?.structureKept) {
      // The host kept titles or order the AI changed. Keep the old base and
      // reload from the folder (reloadFromVault adopts them)
      remotePending = true;
    } else {
      vaultStructure = NT.vaultSync.structureFromSummaries(result?.documents, new Set(submitted.tabs.keys()));
    }
    vaultDirty = false;
    saveHostReason = "";
    notifiedHostReason = "";
    vaultRetryAttempt = 0;
    clearTimeout(vaultRetryTimer);
    vaultRetryTimer = null;
    updateVaultStatus("vault");
    runInBackground(mirrorToBrowser(false), "editor.mirror");
  }

  // Hashes of the submitted content of tabs changed since the last sync
  async function rememberSubmittedHashes(submitted) {
    try {
      const additions = {};
      for (const [tabId, sent] of submitted.tabs) {
        const hash = await NT.vaultSync.hashContent(sent.content);
        if (hash !== submitted.hashes[tabId]) additions[tabId] = hash;
      }
      vaultAltHashes = NT.vaultSync.addAltHashes(vaultAltHashes, additions);
    } catch (error) {
      // Without them a retry may report a conflict copy, but nothing is lost
      NT.reportError(error, { boundary: "editor.altHashes", level: "debug" });
    }
  }

  async function saveToBrowser() {
    // Write only changed documents. The store clones values before writing
    const result = await notesStore.save(state);
    if (!result.ok) throw result.error;
  }

  // Host codes that retrying cannot fix: wait for the next edit instead of retrying
  const NON_RETRYABLE_HOST_CODES = ["TOO_LARGE", "INVALID_ARGUMENT"];

  // User-facing reason for an error reply from the host (the host is connected)
  function describeHostSaveError(error) {
    if (error.hostCode === "TOO_LARGE") {
      // The host message is like "タブが大きすぎます: <tabId>"
      const tabId = /:\s*(\S+)\s*$/.exec(error.message || "")?.[1];
      const found = tabId ? findTabById(tabId) : null;
      if (found) return t("save.tabTooLarge", { title: found.tab.title || found.doc.title });
      return t("save.totalTooLarge");
    }
    return t("save.hostRefused", { message: error.message || error.hostCode });
  }

  // Returns true if an unsynced copy could be kept after a save failure (the caller then stops)
  async function keepUnsyncedCopy(error, snapshotRevision) {
    if (!vaultMode) return false;
    // The host answered with an error: it is connected, so do not say the folder is unreachable
    const hostAnswered = Boolean(error?.hostCode) && vaultClient?.isAvailable?.();
    updateVaultStatus(hostAnswered ? "vault" : "error");
    // The folder write failed. If the browser copy succeeds nothing is lost, so
    // retry as "unsynced" (reconnectVault sends it once connected)
    try {
      await mirrorToBrowser(true);
      NT.reportError(error, { boundary: "editor.save", level: hostAnswered ? "warn" : "debug" });
      savedRevision = snapshotRevision;
      vaultDirty = true;
      lastSaveError = null;
      saveRetryPaused = false;
      if (hostAnswered) {
        saveHostReason = describeHostSaveError(error);
        // Once per distinct reason, not on every retry
        if (saveHostReason !== notifiedHostReason) {
          notifiedHostReason = saveHostReason;
          showSnackbar(saveHostReason, "", null, 12000);
        }
      }
      setSaveStatus(revision === savedRevision ? "unsynced" : "pending");
      if (!(hostAnswered && NON_RETRYABLE_HOST_CODES.includes(error.hostCode))) scheduleVaultRetry();
      return true;
    } catch (mirrorError) {
      NT.reportError(mirrorError, { boundary: "editor.mirror", level: "warn" });
    }
    return false;
  }

  async function saveNow() {
    if (saveBlocked) return;
    saveRetryPaused = false;

    clearTimeout(saveTimer);
    saveTimer = null;

    if (saveInFlight) {
      saveRequested = true;
      return new Promise((resolve) => {
        saveWaiters.push(resolve);
      });
    }

    saveInFlight = true;
    let snapshotRevision = revision;

    try {
      do {
        saveRequested = false;
        captureActiveContent();

        snapshotRevision = revision;
        setSaveStatus("saving");

        if (vaultMode) {
          await saveToVault();
        } else {
          await saveToBrowser();
        }

        savedRevision = snapshotRevision;
        lastSaveError = null;

        if (revision === snapshotRevision) {
          setSaveStatus("saved");
        } else {
          setSaveStatus("saving");
        }
      } while (saveRequested || revision !== savedRevision);
    } catch (error) {
      saveRetryPaused = true;
      if (vaultClient?.isSuperseded?.(error)) {
        // Just aborted along with the old connection by a reconnect. reconnectVault saves again after connecting
        NT.reportError(error, { boundary: "editor.save", level: "debug" });
        return;
      }
      if (await keepUnsyncedCopy(error, snapshotRevision)) return;
      // Known save/Vault codes are shown in the snackbar by the onError subscribers
      lastSaveError = NT.reportError(error, {
        boundary: "editor.save",
        level: "warn",
      });
      setSaveStatus("error");
      if (!NT.ui.shouldNotify(lastSaveError, { level: "warn" })) {
        showErrorSnackbar(
          new NT.AppError(NT.ErrorCode.STORAGE_WRITE, lastSaveError.message, {
            cause: lastSaveError,
          })
        );
      }
    } finally {
      saveInFlight = false;
      saveWaiters.splice(0).forEach((resolve) => resolve());
      if (revision !== savedRevision && !saveBlocked && !saveRetryPaused) {
        scheduleSave();
      }
      // For folder change notifications that arrived during the save
      if (remotePending) handleVaultChanged();
    }
  }

  // Right after startup: send changes that exist only in the browser copy, mirror the folder contents, start retrying if unreachable
  function startVaultSync() {
    if (!vaultMode || readOnlyMode || saveBlocked) return;
    if (vaultDirty) {
      setSaveStatus("unsynced");
      if (vaultReachableAtStart) runInBackground(saveNow(), "editor.save");
    } else if (vaultReachableAtStart) {
      runInBackground(mirrorToBrowser(false), "editor.mirror");
    }
    if (vaultReachableAtStart) runInBackground(imageZones.syncPendingImages(), "editor.images");
    if (!vaultReachableAtStart) scheduleVaultRetry();
  }

  /* ---------- Rail ---------- */

  // Drawer rendering (ui/rail.js). Open/close memory and search filtering are delegated;
  // this passes in the current state and actions (open, menu)
  const rail = NT.rail.create({
    els: { docList: els.docList, railEmpty: els.railEmpty, docSearch: els.docSearch, docRail: els.docRail },
    t,
    icon,
    relativeTime,
    railDrag,
    getState: () => state,
    sortedDocuments,
    isLoadFailed: () => loadError !== null,
    openDocument,
    openDocumentMenu,
    openTabMenu,
    isVisible: railIsVisible,
    onShown: () => {
      if (compactQuery.matches && isDrawerOpen() && !els.docRail.contains(document.activeElement)) {
        focusOpenedDrawer();
      }
    },
  });
  // Called often, so keep the name usable as before
  const renderRail = (options) => rail.render(options);

  function railIsVisible() {
    return compactQuery.matches
      ? els.app.dataset.view !== "doc" || isDrawerOpen()
      : els.app.dataset.rail !== "closed";
  }

  /* ---------- Tabs ---------- */

  function renderTabs() {
    const rendered = NT.ui.boundary("editor.tabs", els.tabs, renderTabsContent, {
      onRetry: renderTabs,
    });
    tabSearch.refresh();
    return rendered;
  }

  function renderTabsContent() {
    const doc = getActiveDoc();
    els.tabs.replaceChildren();

    if (!doc) {
      els.editorPanel.removeAttribute("aria-labelledby");
      return;
    }

    const fragment = document.createDocumentFragment();

    for (const tab of doc.tabs) {
      const active = tab.id === doc.activeTabId;
      const item = document.createElement("div");
      item.className = "tab-item";
      item.setAttribute("role", "presentation");
      item.dataset.active = String(active);
      item.dataset.tabId = tab.id;

      const tabButton = document.createElement("button");
      tabButton.type = "button";
      tabButton.className = "tab";
      tabButton.id = `tab-${tab.id}`;
      tabButton.dataset.tabId = tab.id;
      tabButton.setAttribute("role", "tab");
      tabButton.setAttribute("aria-selected", String(active));
      tabButton.setAttribute("aria-controls", "editor-panel");
      tabButton.tabIndex = active ? 0 : -1;
      tabButton.title = t("tab.titleHint", { title: tab.title });

      const label = document.createElement("span");
      label.className = "tab-label";
      label.textContent = tab.title;
      tabButton.append(label);

      tabButton.addEventListener("click", (event) => {
        if (tabDrag.consumeClick()) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        setActiveTab(tab.id);
      });
      tabButton.addEventListener("dblclick", (event) => {
        event.preventDefault();
        openRenameDialog("tab", tab.id);
      });
      tabButton.addEventListener("keydown", (event) => {
        if (event.key === "F2") {
          event.preventDefault();
          openRenameDialog("tab", tab.id);
        } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          openTabMenu(tab.id, tabButton);
        }
      });
      tabButton.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        openTabMenu(tab.id, tabButton);
      });

      // Put ⋮ inside the tab so it scrolls with it. Only tabs may live in a tablist,
      // so it is a pointer-only decoration, excluded from screen readers and Tab order.
      // On the keyboard, Shift+F10 / the menu key opens the same menu
      const more = document.createElement("span");
      more.className = "tab-more";
      more.setAttribute("aria-hidden", "true");
      // Each press toggles the menu (ui/menu.js)
      more.setAttribute("aria-haspopup", "menu");
      more.title = t("tab.actions");
      more.innerHTML = '<svg class="icon"><use href="#i-more"/></svg>';
      more.addEventListener("click", (event) => {
        event.stopPropagation();
        openTabMenu(tab.id, more);
      });

      item.append(tabButton, more);
      fragment.append(item);
    }

    els.tabs.append(fragment);
    rail.renderTabsOf(doc);

    const activeTab = getActiveTab(doc);
    if (activeTab) {
      els.editorPanel.setAttribute(
        "aria-labelledby",
        `tab-${activeTab.id}`
      );
    }

    const activeButton = activeTab
      ? document.getElementById(`tab-${activeTab.id}`)
      : null;
    if (activeButton) {
      requestAnimationFrame(() => {
        activeButton.scrollIntoView({ block: "nearest", inline: "nearest" });
      });
    }
  }

  function setActiveTab(tabId, { focus = "editor", atEnd = false } = {}) {
    const doc = getActiveDoc();
    if (!doc) return;

    const tab = doc.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return;

    if (doc.activeTabId !== tab.id) {
      saveCurrentViewState();
      // Switching is not an edit, so updatedAt (list order) is unchanged
      doc.activeTabId = tab.id;
      markChanged({ touch: false });
    }

    renderTabs();
    syncEditorToActiveTab({ focus: focus === "editor", atEnd });
    rail.updateDocRow(doc);

    if (focus === "tab") {
      document.getElementById(`tab-${tabId}`)?.focus();
    }
  }

  function syncEditorToActiveTab({ focus = false, atEnd = false } = {}) {
    if (!editor || !monaco) return;

    const doc = getActiveDoc();
    const tab = getActiveTab(doc);

    if (!tab) {
      editor.setModel(null);
      currentModelTabId = null;
      imageZones.clear();
      els.documentStats.textContent = "";
      problemsPanel.set(null);
      return;
    }

    const model = getOrCreateModel(tab);

    if (editor.getModel() !== model) {
      if (currentModelTabId && editor.getModel()) {
        viewStates.set(currentModelTabId, editor.saveViewState());
      }

      editor.setModel(model);
      applyYamlLanguageConfiguration();
      imageZones.clear();
      imageZones.schedule(0);

      const savedView = viewStates.get(tab.id);
      if (savedView) {
        editor.restoreViewState(savedView);
      } else if (atEnd) {
        const lineNumber = model.getLineCount();
        editor.setPosition({
          lineNumber,
          column: model.getLineMaxColumn(lineNumber),
        });
      } else {
        editor.setPosition({ lineNumber: 1, column: 1 });
      }

      currentModelTabId = tab.id;
      validateNow(model);
    }

    if (focus) editor.focus();
  }

  function saveCurrentViewState() {
    if (!editor || !currentModelTabId || !editor.getModel()) return;
    viewStates.set(currentModelTabId, editor.saveViewState());
  }

  function getOrCreateModel(tab) {
    if (!monaco) return null;

    let model = models.get(tab.id);
    if (model && !model.isDisposed()) return model;

    model = monaco.editor.createModel(
      tab.content,
      YAML_LANGUAGE_ID,
      monaco.Uri.parse(`inmemory://yaml-notes/${tab.id}.yaml`)
    );
    // Language configuration is reset when the model is created, so apply it again right after
    applyYamlLanguageConfiguration();
    models.set(tab.id, model);
    model.onDidChangeContent(() => handleModelContentChanged(tab.id, model));
    return model;
  }

  function handleModelContentChanged(tabId, model) {
    if (applyingRemote) return;

    const found = findTabById(tabId);
    if (!found) return;

    const { doc, tab } = found;
    tab.content = model.getValue();
    markChanged({ doc, tab });

    if (editor?.getModel() === model) {
      scheduleValidation(model);
      imageZones.schedule();
    }
    if (doc.id === state.activeDocumentId) tabSearch.refresh();
    // The edit makes this document the latest, which can move its row
    rail.refreshAfterEdit(doc);
  }

  function disposeTabModel(tabId) {
    const model = models.get(tabId);
    if (!model) return;

    if (editor?.getModel() === model) {
      editor.setModel(null);
      currentModelTabId = null;
      imageZones.clear();
    }

    model.dispose();
    models.delete(tabId);
    viewStates.delete(tabId);
  }

  function addTab() {
    const doc = getActiveDoc();
    if (!doc) return;

    saveCurrentViewState();

    const tab = createTab(nextTabNumber(doc));
    doc.tabs.push(tab);
    doc.activeTabId = tab.id;
    markChanged({ doc });

    renderRail();
    renderTabs();
    // Focus goes to the editor once the naming dialog closes
    syncEditorToActiveTab({ atEnd: true });
    rail.refreshAfterEdit(doc);

    // Name the new tab right away; closing the dialog returns to the editor
    openRenameDialog("tab", tab.id, { added: true });
  }

  // focusEditor: renamed from the tab strip, so go back to writing
  function renameTab(tabId, title, { focusEditor = false } = {}) {
    const found = findTabById(tabId);
    if (!found) return;

    found.tab.title = title;
    markChanged({ doc: found.doc, tab: found.tab });

    renderTabs();
    rail.refreshAfterRename(found.doc);

    requestAnimationFrame(() => {
      if (focusEditor && editor) editor.focus();
      else document.getElementById(`tab-${tabId}`)?.focus();
    });
  }

  function moveTab(tabId, delta, { focusRail = false } = {}) {
    const doc = findTabById(tabId)?.doc;
    if (!doc) return;

    const index = doc.tabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;

    const target = index + delta;
    if (target < 0 || target >= doc.tabs.length) return;

    const [tab] = doc.tabs.splice(index, 1);
    doc.tabs.splice(target, 0, tab);
    markChanged({ doc });

    renderTabs();
    renderRail();
    requestAnimationFrame(() => {
      const focusTarget = focusRail
        ? els.docList.querySelector(`.doc-tab-item[data-tab-id="${CSS.escape(tabId)}"] .doc-tab-menu`)
        : document.getElementById(`tab-${tabId}`);
      focusTarget?.focus();
    });
  }

  // Move tabs dragged in the drawer (from ui/rail-drag.js). The destination is decided in
  // lib/tab-move.js. If the open tab moves to another document, the editor
  // switches to a tab remaining in the original document
  function moveRailTabs(tabIds, docId, beforeTabId) {
    if (readOnlyMode || saveBlocked) return;
    captureActiveContent();
    saveCurrentViewState();
    const result = NT.tabMove.moveTabs(state, tabIds, docId, beforeTabId, {
      createTab: (doc) => createTab(nextTabNumber(doc)),
      now,
    });
    if (!result.changed) return;
    markChanged({ touch: false });
    renderRail();
    renderWorkspace();
    applyView();
    requestAnimationFrame(() => {
      els.docList
        .querySelector(`.doc-tab-item[data-tab-id="${CSS.escape(result.movedIds[0])}"] .doc-tab-row`)
        ?.focus({ preventScroll: true, focusVisible: false });
    });
  }

  function renameDocument(docId, title) {
    const doc = state.documents.find((candidate) => candidate.id === docId);
    if (!doc) return;

    doc.title = title;
    markChanged({ doc });

    if (
      state.activeDocumentId === docId &&
      document.activeElement !== els.docTitle
    ) {
      els.docTitle.value = doc.title;
    }

    rail.refreshAfterRename(doc);

    requestAnimationFrame(() => {
      const menuButton = els.docList.querySelector(
        `[data-menu-doc-id="${CSS.escape(docId)}"]`
      );
      (menuButton ?? els.docSearch).focus();
    });
  }

  function deleteTab(tabId) {
    const found = findTabById(tabId);
    if (!found) return;

    const { doc, tab } = found;
    if (doc.tabs.length <= 1) {
      showSnackbar(t("tab.lastCannotDeleteNotice"));
      return;
    }

    clearTimeout(deleteUndoTimer);
    deleteUndoTimer = null;
    if (lastDeletedTab) disposeTabModel(lastDeletedTab.tab.id);

    const index = doc.tabs.findIndex((candidate) => candidate.id === tabId);
    if (index < 0) return;

    if (editor?.getModel() === models.get(tabId)) {
      saveCurrentViewState();
      editor.setModel(null);
      currentModelTabId = null;
      imageZones.clear();
    }

    doc.tabs.splice(index, 1);
    viewStates.delete(tabId);
    lastDeletedTab = { docId: doc.id, tab, index };

    if (doc.activeTabId === tabId) {
      const next = doc.tabs[Math.max(0, index - 1)] ?? doc.tabs[0];
      doc.activeTabId = next.id;
    }

    markChanged({ doc });

    renderRail();
    renderTabs();
    syncEditorToActiveTab({ focus: true });
    rail.updateDocRow(doc);

    showSnackbar(t("tab.deleted", { title: tab.title }), t("common.undo"), () => {
      undoDeleteTab();
    });

    deleteUndoTimer = setTimeout(() => {
      if (lastDeletedTab?.tab.id === tab.id) {
        disposeTabModel(tab.id);
        lastDeletedTab = null;
      }
    }, 8000);
  }

  function undoDeleteTab() {
    const pending = lastDeletedTab;
    if (!pending) return;

    clearTimeout(deleteUndoTimer);
    deleteUndoTimer = null;

    const doc = state.documents.find((candidate) => candidate.id === pending.docId);
    if (!doc) {
      lastDeletedTab = null;
      return;
    }

    if (doc.tabs.some((tab) => tab.id === pending.tab.id)) {
      lastDeletedTab = null;
      return;
    }

    const index = Math.min(pending.index, doc.tabs.length);
    doc.tabs.splice(index, 0, pending.tab);
    doc.activeTabId = pending.tab.id;
    markChanged({ doc });
    lastDeletedTab = null;

    renderRail();
    renderWorkspace();
    applyView();
    showSnackbar(t("tab.restored"));

    requestAnimationFrame(() => {
      document.getElementById(`tab-${pending.tab.id}`)?.focus();
    });
  }

  function handleTabListKeydown(event) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      return;
    }

    const target = event.target;
    if (!(target instanceof Element) || !target.closest('[role="tab"]')) {
      return;
    }

    const doc = getActiveDoc();
    if (!doc) return;

    event.preventDefault();

    const currentIndex = Math.max(
      0,
      doc.tabs.findIndex((tab) => tab.id === doc.activeTabId)
    );
    let nextIndex = currentIndex;

    if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + doc.tabs.length) % doc.tabs.length;
    } else if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % doc.tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = doc.tabs.length - 1;
    }

    setActiveTab(doc.tabs[nextIndex].id, { focus: "tab" });
  }

  function commitTabOrder(tabId, order) {
    const doc = getActiveDoc();
    if (!doc) return;

    if (order.length !== doc.tabs.length) {
      renderTabs();
      return;
    }

    const byId = new Map(doc.tabs.map((tab) => [tab.id, tab]));
    const reordered = order.map((id) => byId.get(id));
    if (reordered.some((tab) => !tab)) {
      renderTabs();
      return;
    }

    const changed = reordered.some(
      (tab, index) => tab.id !== doc.tabs[index].id
    );

    if (changed) {
      doc.tabs = reordered;
      markChanged({ doc });
    }

    renderTabs();
    requestAnimationFrame(() => {
      document.getElementById(`tab-${tabId}`)?.focus();
    });
  }

  /* ---------- Documents ---------- */

  function openDocument(docId, tabId = null) {
    const doc = state.documents.find((candidate) => candidate.id === docId);
    if (!doc) return;

    const tab = tabId ? doc.tabs.find((candidate) => candidate.id === tabId) : null;
    const tabChanged = tab && doc.activeTabId !== tab.id;
    if (state.activeDocumentId !== docId || tabChanged) {
      saveCurrentViewState();
      state.activeDocumentId = docId;
      // Switching is not an edit, so updatedAt (list order) is unchanged
      if (tabChanged) doc.activeTabId = tab.id;
      ensureActiveTab(doc);
      markChanged({ touch: false });
    }

    closeDrawer({ restoreFocus: false });
    renderRail();
    renderWorkspace();
    applyView();

    requestAnimationFrame(() => {
      if (editor) editor.focus();
    });
  }

  function addDocument() {
    // Creating while loading failed could overwrite saved data
    if (loadError !== null) return;
    saveCurrentViewState();
    railDrag.clear();

    const doc = createDocument();
    state.documents.unshift(doc);
    state.activeDocumentId = doc.id;
    revision += 1;

    closeDrawer({ restoreFocus: false });
    renderRail();
    renderWorkspace();
    applyView();
    runInBackground(saveNow(), "editor.save");

    requestAnimationFrame(() => {
      if (editor) editor.focus();
    });
  }

  function requestDeleteDocument(docId = state.activeDocumentId) {
    const doc = state.documents.find((candidate) => candidate.id === docId);
    if (!doc) return;

    pendingDeleteDocId = doc.id;
    els.confirmText.textContent = t("doc.confirmDelete", { title: doc.title, count: doc.tabs.length });
    els.confirmDialog.showModal();
  }

  function deleteDocument(docId) {
    const index = state.documents.findIndex((doc) => doc.id === docId);
    if (index < 0) return;

    const wasActive = state.activeDocumentId === docId;
    const [doc] = state.documents.splice(index, 1);
    rail.forget(doc.id);

    for (const tab of doc.tabs) disposeTabModel(tab.id);

    if (lastDeletedTab?.docId === docId) {
      clearTimeout(deleteUndoTimer);
      deleteUndoTimer = null;
      disposeTabModel(lastDeletedTab.tab.id);
      lastDeletedTab = null;
    }

    if (wasActive) {
      if (compactQuery.matches) {
        state.activeDocumentId = null;
      } else {
        const next = sortedDocuments()[0] ?? null;
        state.activeDocumentId = next?.id ?? null;
      }
    }

    markChanged({ touch: false });

    renderRail();
    renderWorkspace();
    applyView();
    showSnackbar(t("doc.deleted", { title: doc.title }));

    requestAnimationFrame(() => {
      if (!wasActive) {
        const focusedDoc = state.activeDocumentId
          ? els.docList.querySelector(
              `[data-menu-doc-id="${CSS.escape(state.activeDocumentId)}"]`
            )
          : null;
        (
          focusedDoc ??
          els.docList.querySelector(".doc-row-menu") ??
          els.docList.querySelector(".doc-row") ??
          els.newDoc
        ).focus();
        return;
      }

      if (compactQuery.matches) {
        els.docSearch.focus();
        return;
      }

      if (editor && getActiveDoc()) editor.focus();
      else els.newDoc.focus();
    });
  }

  /* ---------- Workspace ---------- */

  // Failures go in a dedicated slot. The Monaco host and status sections are
  // static DOM and are not removed. Retry re-renders this part
  function renderWorkspace() {
    return NT.ui.slotBoundary(
      "editor.workspace",
      els.workspaceFallback,
      renderWorkspaceContent,
      { onRetry: renderWorkspace }
    );
  }

  function renderWorkspaceContent() {
    // On load failure, report the situation instead of showing an empty note
    const blocked = loadError !== null;
    els.loadError.hidden = !blocked;
    if (blocked) {
      tabSearch.setOpen(false, { restoreFocus: false });
      els.docLayout.hidden = true;
      els.noDoc.hidden = true;
      return;
    }

    const doc = getActiveDoc();
    const hasDocuments = state.documents.length > 0;
    els.docLayout.hidden = !doc;
    els.noDoc.hidden = Boolean(doc);
    els.noDocTitle.textContent = hasDocuments
      ? t("empty.selectTitle")
      : t("empty.startTitle");
    els.noDocText.textContent = hasDocuments
      ? t("empty.selectBody")
      : t("empty.startBody");
    els.emptyNewDocLabel.textContent = hasDocuments
      ? t("empty.createNew")
      : t("empty.createFirst");

    if (!doc) {
      tabSearch.setOpen(false, { restoreFocus: false });
      if (editor?.getModel()) {
        saveCurrentViewState();
        editor.setModel(null);
        currentModelTabId = null;
      }
      imageZones.clear();
      els.docTitle.value = "";
      els.tabs.replaceChildren();
      els.editorPanel.removeAttribute("aria-labelledby");
      return;
    }

    ensureActiveTab(doc);

    if (document.activeElement !== els.docTitle) {
      els.docTitle.value = doc.title;
    }

    renderTabs();
    syncEditorToActiveTab({ focus: false });
  }

  function isDrawerOpen() {
    return els.app.dataset.drawer === "open";
  }

  function updateRailToggle() {
    if (compactQuery.matches) {
      const open = isDrawerOpen();
      els.toggleRail.setAttribute("aria-expanded", String(open));
      const label = open
        ? t("rail.close")
        : t("rail.open");
      els.toggleRail.setAttribute("aria-label", label);
      els.toggleRail.title = label;
      return;
    }

    const open = els.app.dataset.rail !== "closed";
    els.toggleRail.setAttribute("aria-expanded", String(open));
    const label = open
      ? t("rail.collapse")
      : t("rail.open");
    els.toggleRail.setAttribute("aria-label", label);
    els.toggleRail.title = label;
  }

  function applyRailLayout() {
    const doc = getActiveDoc();
    const collapsed =
      !compactQuery.matches && railCollapsed && Boolean(doc);
    els.app.dataset.rail = collapsed ? "closed" : "open";
    updateRailToggle();
    rail.setVisible();
  }

  function setRailCollapsed(collapsed, { persist = true } = {}) {
    const hadFocus = els.docRail.contains(document.activeElement);
    railCollapsed = collapsed;

    if (persist) saveLayoutPreference(RAIL_PREF_KEY, collapsed);

    // Animate only when toggled by button (after a reload it is shown already closed)
    els.app.dataset.railMotion = "on";
    applyRailLayout();

    if (collapsed && hadFocus) {
      requestAnimationFrame(() => els.toggleRail.focus());
    }
  }

  function saveLayoutPreference(key, enabled) {
    try {
      globalThis.localStorage?.setItem(key, enabled ? "1" : "0");
    } catch (error) {
      // Toggle the display even if the setting cannot be saved
      NT.reportError(error, { boundary: "editor.settings.layout", level: "warn" });
    }
  }

  // persist: remember the state for the next visit (false when reopening it on load)
  function openDrawer({ persist = true } = {}) {
    if (!compactQuery.matches || !getActiveDoc() || isDrawerOpen()) return;

    if (persist) {
      preferredDrawerOpen = true;
      saveLayoutPreference(DRAWER_PREF_KEY, true);
    }
    els.app.dataset.drawer = "open";
    els.workspace.inert = true;
    updateRailToggle();
    rail.setVisible();

    requestAnimationFrame(focusOpenedDrawer);
  }

  // Focus the current document's row, or the search while the rows still wait
  // or slide (focusing a moving row would scroll to where it is mid-slide)
  function focusOpenedDrawer() {
    if (!compactQuery.matches || !isDrawerOpen()) return;
    if (rail.isPending()) {
      if (!els.docRail.contains(document.activeElement)) els.docSearch.focus({ preventScroll: true });
      return;
    }
    const activeRow = els.docList.querySelector('.doc-row[aria-current="true"]');
    if (activeRow && !rail.isMoving()) {
      activeRow.focus();
      return;
    }
    const rowBounds = activeRow?.getBoundingClientRect();
    const listBounds = els.docList.getBoundingClientRect();
    const visibleRow = rowBounds && rowBounds.top >= listBounds.top && rowBounds.bottom <= listBounds.bottom;
    (visibleRow ? activeRow : els.docSearch).focus({ preventScroll: true });
  }

  // A close that only makes room (opening a document, going wide) keeps the
  // chosen state; persist defaults to restoreFocus, which only a user's close sets
  function closeDrawer({ restoreFocus = true, persist = restoreFocus } = {}) {
    if (!isDrawerOpen()) return;

    if (persist) {
      preferredDrawerOpen = false;
      saveLayoutPreference(DRAWER_PREF_KEY, false);
    }
    els.app.dataset.drawer = "closed";
    els.workspace.inert = false;
    updateRailToggle();
    rail.setVisible();

    if (restoreFocus && compactQuery.matches && getActiveDoc()) {
      els.toggleRail.focus();
    }
  }

  function toggleDrawer() {
    if (isDrawerOpen()) closeDrawer();
    else openDrawer();
  }

  function toggleRailPanel() {
    if (compactQuery.matches) {
      toggleDrawer();
      return;
    }

    setRailCollapsed(!railCollapsed);
  }

  function applyView() {
    const doc = getActiveDoc();

    if (!compactQuery.matches || !doc) {
      closeDrawer({ restoreFocus: false });
    }

    els.app.dataset.view = doc ? "doc" : "list";
    applyRailLayout();
  }

  /* ---------- Menus ---------- */

  // vertical: ⋮ on drawer tabs. The list is vertical, so the labels say move up/down
  function openTabMenu(tabId, anchor, { vertical = false } = {}) {
    const found = findTabById(tabId);
    if (!found) return;
    const { doc, tab } = found;

    menu.open(
      anchor,
      [
        {
          label: t("tab.rename"),
          iconName: "edit",
          onSelect: () => openRenameDialog("tab", tab.id, { fromRail: vertical }),
        },
        {
          label: t(vertical ? "tab.moveUp" : "tab.moveLeft"),
          iconName: "back",
          iconClass: vertical ? "menu-icon-vertical" : "",
          disabled: doc.tabs.findIndex((candidate) => candidate.id === tab.id) === 0,
          onSelect: () => moveTab(tab.id, -1, { focusRail: vertical }),
        },
        {
          label: t(vertical ? "tab.moveDown" : "tab.moveRight"),
          iconName: "forward",
          iconClass: vertical ? "menu-icon-vertical" : "",
          disabled:
            doc.tabs.findIndex((candidate) => candidate.id === tab.id) ===
            doc.tabs.length - 1,
          onSelect: () => moveTab(tab.id, 1, { focusRail: vertical }),
        },
        {
          label: t("tab.delete"),
          iconName: "trash",
          danger: true,
          disabled: doc.tabs.length <= 1,
          title: doc.tabs.length <= 1 ? t("tab.lastCannotDelete") : "",
          onSelect: () => deleteTab(tab.id),
        },
      ],
      t("tab.actions")
    );
  }

  function openDocumentMenu(docId, anchor) {
    const doc = state.documents.find((candidate) => candidate.id === docId);
    if (!doc) return;

    menu.open(
      anchor,
      [
        {
          label: t("doc.rename"),
          iconName: "edit",
          onSelect: () => openRenameDialog("document", doc.id),
        },
        {
          label: t("common.delete"),
          iconName: "trash",
          danger: true,
          onSelect: () => requestDeleteDocument(doc.id),
        },
      ],
      t("doc.actions")
    );
  }

  /* ---------- Dialogs ---------- */

  // fromRail: opened from the drawer (focus returns there).
  // added: naming a tab just added (focus goes to the editor even on cancel)
  function openRenameDialog(kind, id, { fromRail = false, added = false } = {}) {
    let currentTitle = "";
    let dialogTitle = "";
    let fieldLabel = "";

    if (kind === "tab") {
      const found = findTabById(id);
      if (!found) return;
      currentTitle = found.tab.title;
      dialogTitle = t("rename.tabTitle");
      fieldLabel = t("rename.tabLabel");
    } else {
      const doc = state.documents.find((candidate) => candidate.id === id);
      if (!doc) return;
      currentTitle = doc.title;
      dialogTitle = t("rename.docTitle");
      fieldLabel = t("rename.docLabel");
    }

    menu.close({ restoreFocus: false });
    pendingRename = { kind, id, fromRail, added };
    els.renameTitle.textContent = dialogTitle;
    els.renameLabel.textContent = fieldLabel;
    els.renameInput.maxLength = kind === "document" ? 120 : 80;
    els.renameInput.value = currentTitle;
    els.renameInput.setCustomValidity("");
    els.renameDialog.returnValue = "";
    els.renameDialog.showModal();

    requestAnimationFrame(() => {
      els.renameInput.focus();
      els.renameInput.select();
    });
  }

  function focusRenameTarget(pending) {
    if (!pending) return;

    if (pending.kind === "tab") {
      document.getElementById(`tab-${pending.id}`)?.focus();
      return;
    }

    const menuButton = els.docList.querySelector(
      `[data-menu-doc-id="${CSS.escape(pending.id)}"]`
    );
    (menuButton ?? els.docSearch).focus();
  }

  function handleRenameClose() {
    const pending = pendingRename;
    pendingRename = null;
    if (!pending) return;

    const title = els.renameInput.value.trim();
    if (els.renameDialog.returnValue === "ok" && title) {
      if (pending.kind === "tab") {
        renameTab(pending.id, title, { focusEditor: !pending.fromRail });
        return;
      }
      renameDocument(pending.id, title);
      return;
    }

    // A tab just added can be written in even if the name was left as it is
    if (pending.added && editor) {
      requestAnimationFrame(() => editor?.focus());
      return;
    }
    focusRenameTarget(pending);
  }

  function handleConfirmClose() {
    const docId = pendingDeleteDocId;
    pendingDeleteDocId = null;
    if (els.confirmDialog.returnValue === "confirm" && docId) {
      deleteDocument(docId);
    }
  }

  function openHelp() {
    menu.close({ restoreFocus: false });
    els.helpDialog.showModal();
  }

  function openSettings() {
    menu.close({ restoreFocus: false });
    settings.open();
  }

  /* ---------- Snackbar ---------- */

  function showSnackbar(message, actionLabel = "", action = null, duration = 7000) {
    clearTimeout(snackbarTimer);
    snackbarActionHandler = action;
    els.snackbarText.textContent = message;

    if (actionLabel && action) {
      els.snackbarAction.hidden = false;
      els.snackbarAction.textContent = actionLabel;
    } else {
      els.snackbarAction.hidden = true;
      els.snackbarAction.textContent = "";
    }

    els.snackbar.dataset.open = "true";
    snackbarTimer = setTimeout(hideSnackbar, duration);
  }

  function hideSnackbar() {
    clearTimeout(snackbarTimer);
    snackbarTimer = null;
    snackbarActionHandler = null;
    els.snackbar.dataset.open = "false";
  }

  /* ---------- Monaco ---------- */

  function extensionUrl(path) {
    // Outside the extension (e.g. opened as a file), use a URL relative to this page
    const getURL = globalThis.chrome?.runtime?.getURL;
    return typeof getURL === "function"
      ? getURL.call(chrome.runtime, path)
      : new URL(path, location.href).href;
  }

  function loadMonaco() {
    return new Promise((resolve, reject) => {
      if (typeof globalThis.require !== "function") {
        reject(new Error("Monaco loader is not available"));
        return;
      }

      globalThis.MonacoEnvironment = {
        locale: t("locale.short"),
        getWorker(_moduleId, label) {
          const workerLabel = label || "editorWorkerService";
          return new Worker(
            `${extensionUrl(
              "vendor/monaco/vs/base/worker/workerMain.js"
            )}#${workerLabel}`
          );
        },
      };

      globalThis.require.config({
        paths: { vs: extensionUrl("vendor/monaco/vs") },
      });

      const timer = setTimeout(() => {
        reject(new Error("Monaco load timed out"));
      }, 20000);

      globalThis.require(
        ["vs/editor/editor.main"],
        (monacoInstance) => {
          // Load the YAML language definition after editor.api is defined
          globalThis.require(
            ["vs/basic-languages/yaml/yaml"],
            (yamlModule) => {
              clearTimeout(timer);
              resolve({ monaco: monacoInstance, yaml: yamlModule });
            },
            (error) => {
              clearTimeout(timer);
              reject(error);
            }
          );
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }

  function preferredTheme() {
    return darkQuery.matches ? "yaml-notes-dark" : "yaml-notes-light";
  }

  // Monaco colors are built from the M3 color roles in tokens.css. The palette reads
  // values for the current scheme (light/dark), so it is rebuilt on every switch
  function defineThemes() {
    const styles = getComputedStyle(document.documentElement);
    const readRole = (role) =>
      styles.getPropertyValue(`--md-sys-color-${role}`);
    monaco.editor.defineTheme(
      preferredTheme(),
      NT.ui.monacoTheme(readRole, { dark: darkQuery.matches })
    );
  }

  function registerYamlLanguage(yamlModule) {
    yamlModuleRef = yamlModule;

    // Use a custom language ID so Monaco's lazy loading does not overwrite the configuration
    monaco.languages.register({
      id: YAML_LANGUAGE_ID,
      extensions: [".yaml", ".yml"],
      aliases: ["YAML", "yaml", "YML", "yml"],
      mimetypes: ["application/x-yaml", "text/x-yaml"],
    });

    if (yamlModule?.language) {
      monaco.languages.setMonarchTokensProvider(
        YAML_LANGUAGE_ID,
        yamlModule.language
      );
    }

    applyYamlLanguageConfiguration();
  }

  function applyYamlLanguageConfiguration() {
    if (!monaco || !yamlModuleRef) return;

    const IndentAction = monaco.languages.IndentAction;
    const builtIn = yamlModuleRef.conf ?? {};

    monaco.languages.setLanguageConfiguration(YAML_LANGUAGE_ID, {
      ...builtIn,
      comments: { lineComment: "#" },
      brackets: builtIn.brackets ?? [
        ["{", "}"],
        ["[", "]"],
        ["(", ")"],
      ],
      autoClosingPairs: builtIn.autoClosingPairs ?? [
        { open: "{", close: "}" },
        { open: "[", close: "]" },
        { open: "(", close: ")" },
        { open: '"', close: '"', notIn: ["string", "comment"] },
        { open: "'", close: "'", notIn: ["string", "comment"] },
      ],
      surroundingPairs: builtIn.surroundingPairs ?? [
        { open: "{", close: "}" },
        { open: "[", close: "]" },
        { open: "(", close: ")" },
        { open: '"', close: '"' },
        { open: "'", close: "'" },
      ],
      folding: builtIn.folding ?? { offSide: true },
      onEnterRules: [
        {
          beforeText: /^\s*#.*$/,
          action: { indentAction: IndentAction.None },
        },
        {
          beforeText: /^(\s*)-\s+[^#].*:\s*$/,
          action: { indentAction: IndentAction.Indent },
        },
        {
          beforeText: /^(\s*)-\s+[^#].*[|>][+-]?\d*\s*$/,
          action: { indentAction: IndentAction.Indent },
        },
        {
          beforeText: /^(\s*)-\s+.+$/,
          action: { indentAction: IndentAction.None, appendText: "- " },
        },
        {
          beforeText: /^(\s*)[^#\s][^:]*:\s*$/,
          action: { indentAction: IndentAction.Indent },
        },
        {
          // Quoted key (may contain a colon, as in "a: b":)
          beforeText: /^(\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:\s*$/,
          action: { indentAction: IndentAction.Indent },
        },
        {
          beforeText: /^(\s*)[^#\s][^:]*:\s+[|>][+-]?\d*\s*$/,
          action: { indentAction: IndentAction.Indent },
        },
        {
          beforeText: /^\s*$/,
          action: { indentAction: IndentAction.Outdent },
        },
      ],
    });
  }

  function createEditor() {
    const lineHeight = 25;
    editor = monaco.editor.create(els.editorHost, {
      model: null,
      readOnly: readOnlyMode || viewMode,
      domReadOnly: viewMode,
      readOnlyMessage: { value: t("editor.viewModeMessage") },
      theme: preferredTheme(),
      fontFamily: uiFont,
      fontSize: 15,
      lineHeight,
      padding: { top: lineHeight, bottom: 0 },
      fontLigatures: false,
      minimap: { enabled: false },
      wordWrap: "on",
      wrappingIndent: "indent",
      automaticLayout: true,
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      cursorBlinking: "smooth",
      cursorSmoothCaretAnimation: "on",
      renderLineHighlight: "all",
      lineNumbers: "on",
      lineNumbersMinChars: 3,
      glyphMargin: false,
      folding: true,
      showFoldingControls: "mouseover",
      renderWhitespace: "selection",
      tabSize: 4,
      insertSpaces: true,
      // Inside leading indentation, ←→ move one level (4 characters) at a time
      stickyTabStops: true,
      detectIndentation: false,
      trimAutoWhitespace: true,
      bracketPairColorization: { enabled: true },
      guides: {
        indentation: true,
        bracketPairs: false,
        highlightActiveIndentation: true,
      },
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      overviewRulerBorder: false,
      scrollbar: {
        vertical: "hidden",
        horizontal: "hidden",
        verticalScrollbarSize: 0,
        horizontalScrollbarSize: 0,
        useShadows: false,
      },
      stickyScroll: { enabled: false },
      unicodeHighlight: {
        ambiguousCharacters: false,
        invisibleCharacters: false,
      },
      accessibilitySupport: "auto",
      ariaLabel: t("editor.ariaLabel"),
      contextmenu: true,
      fixedOverflowWidgets: true,
      suggest: { showWords: false },
    });
    applyViewModeToInput();
    if (viewModeAvailable) {
      // getDomNode() is null before a model exists and the textarea changes per tab. Listen on the host element
      els.editorHost.addEventListener("focusin", applyViewModeToInput, true);
      editor.onDidChangeModel(() => applyViewModeToInput());
    }
    NT.editorInput.install(editor, monaco, {
      isReadOnly: () => readOnlyMode,
      getSettings: () => settings.get(),
    });
    // Align wrapped "key: value" lines to the value column and fix IME display on wrapped lines
    NT.monacoWrap?.install(editor, monaco);
    // For keys like "heading: description": draw the description like a value and the quotes dimmed
    NT.describedKey?.install(editor, monaco);
    tabSearch.attachEditor();

    editor.onDidFocusEditorText(() => {
      // Make sure the language configuration is applied on first focus too
      applyYamlLanguageConfiguration();
    });

    let bottomPadding = 0;
    const updateLayout = ({ contentWidth, height }) => {
      const padding = Math.max(0, Math.floor((height - lineHeight) / 2));
      if (padding !== bottomPadding) {
        bottomPadding = padding;
        editor.updateOptions({ padding: { top: lineHeight, bottom: padding } });
      }
      imageZones.handleLayout(contentWidth);
    };
    editor.onDidLayoutChange(updateLayout);
    updateLayout(editor.getLayoutInfo());
  }

  function updateTheme() {
    if (!monaco) return;
    defineThemes();
    monaco.editor.setTheme(preferredTheme());
  }

  function updateDocumentStats(model, text) {
    let words = 0;
    for (const line of text.split(/\r?\n/)) {
      for (const { isWordLike } of wordSegmenter.segment(line)) {
        if (isWordLike) words++;
      }
    }
    els.documentStats.textContent = t("editor.stats", { lines: model.getLineCount(), words });
  }

  function scheduleValidation(model) {
    clearTimeout(validationTimer);
    validationTimer = setTimeout(() => {
      validationTimer = null;
      if (!model || model.isDisposed()) return;
      if (model !== editor?.getModel()) return;
      validateNow(model);
    }, VALIDATION_DELAY);
  }

  function validateNow(model) {
    if (!model || model.isDisposed()) return;
    const text = model.getValue();
    updateDocumentStats(model, text);
    const yaml = globalThis.jsyaml;
    if (!yaml || !monaco) {
      problemsPanel.set(null);
      return;
    }

    try {
      yaml.loadAll(text, { schema: yaml.DEFAULT_SCHEMA });
      monaco.editor.setModelMarkers(model, VALIDATION_OWNER, []);
      if (model === editor?.getModel()) problemsPanel.set([]);
    } catch (error) {
      const { line, column, endColumn, message } = NT.yamlErrors.problemFrom(error, {
        lineCount: model.getLineCount(),
        lineMaxColumn: (l) => model.getLineMaxColumn(l),
      });

      monaco.editor.setModelMarkers(model, VALIDATION_OWNER, [
        {
          severity: monaco.MarkerSeverity.Error,
          message,
          source: "YAML",
          startLineNumber: line,
          startColumn: column,
          endLineNumber: line,
          endColumn,
        },
      ]);

      if (model === editor?.getModel()) {
        problemsPanel.set([{ line, column, message }]);
      }
    }
  }

  /* ---------- Events ---------- */

  function bindStaticEvents() {
    els.newDoc.addEventListener("click", addDocument);
    els.emptyNewDoc.addEventListener("click", addDocument);
    els.addTab.addEventListener("click", addTab);
    els.toggleRail.addEventListener("click", toggleRailPanel);
    els.drawerClose.addEventListener("click", () => closeDrawer());
    els.drawerScrim.addEventListener("click", () => closeDrawer());
    els.openHelp.addEventListener("click", openHelp);
    if (viewModeAvailable) {
      applyViewModeToInput();
      els.editModeRow.hidden = false;
      els.editMode.checked = !viewMode;
      els.editMode.addEventListener("change", () => setViewMode(!els.editMode.checked));
    }
    els.openSettings.addEventListener("click", openSettings);
    settings.bindEvents();
    els.reloadPage.addEventListener("click", () => location.reload());
    els.vaultStatus.addEventListener("click", openSaveDetails);
    problemsPanel.bindEvents();
    els.saveDetailsAi.addEventListener("click", () => {
      els.saveDetails.close();
      openSettings();
    });
    els.saveDetailsChange.addEventListener("click", () => {
      els.saveDetails.close();
      locationDialog.requestLocationSettings();
    });

    tabSearch.bindEvents();
    railDrag.bindEvents();

    // Clear the selection so tabs hidden by search are not carried along selected
    els.docSearch.addEventListener("input", () => {
      railDrag.clear();
      renderRail();
    });
    NT.searchClear.attach(els.docSearch, document.getElementById("doc-search-clear"));
    NT.searchClear.attach(document.getElementById("tab-search-input"), document.getElementById("tab-search-clear"));
    els.docSearch.addEventListener("keydown", (event) => {
      if (isImeKey(event)) return;
      if (event.key === "Escape" && els.docSearch.value) {
        event.preventDefault();
        event.stopPropagation();
        els.docSearch.value = "";
        els.docSearch.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });

    els.renameInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || isImeKey(event)) return;

      event.preventDefault();
      const title = els.renameInput.value.trim();
      if (!title) {
        els.renameInput.setCustomValidity(t("rename.required"));
        els.renameInput.reportValidity();
        return;
      }

      els.renameInput.setCustomValidity("");
      els.renameDialog.close("ok");
    });

    els.renameInput.addEventListener("input", () => {
      els.renameInput.setCustomValidity("");
    });

    els.docTitle.addEventListener("focus", () => {
      const doc = getActiveDoc();
      titleEditStart = doc?.title ?? "";
      titleEditStartUpdatedAt = doc?.updatedAt ?? 0;
    });

    els.docTitle.addEventListener("input", () => {
      const doc = getActiveDoc();
      if (!doc) return;

      doc.title = els.docTitle.value;
      markChanged({ doc });
      rail.refreshAfterRename(doc);
    });

    els.docTitle.addEventListener("keydown", (event) => {
      if (isImeKey(event)) return;
      if (event.key === "Enter") {
        event.preventDefault();
        els.docTitle.blur();
        requestAnimationFrame(() => editor?.focus());
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        const doc = getActiveDoc();
        if (doc) {
          doc.title = titleEditStart;
          els.docTitle.value = titleEditStart;
          // Restore the order from before typing (undo updatedAt advanced on each input)
          doc.updatedAt = titleEditStartUpdatedAt;
          rail.refreshAfterRename(doc);
          markChanged({ touch: false });
        }
        els.docTitle.blur();
      }
    });

    els.docTitle.addEventListener("blur", () => {
      const doc = getActiveDoc();
      if (!doc) return;

      const title = els.docTitle.value.trim() || DEFAULT_DOC_TITLE;
      if (title !== doc.title || els.docTitle.value !== title) {
        doc.title = title;
        els.docTitle.value = title;
        markChanged({ doc });
        rail.refreshAfterRename(doc);
      }
    });

    els.tabs.addEventListener("keydown", handleTabListKeydown);
    tabDrag.bindEvents();
    menu.bindEvents();

    els.confirmDialog.addEventListener("close", handleConfirmClose);
    els.renameDialog.addEventListener("close", handleRenameClose);

    els.snackbarAction.addEventListener("click", () => {
      const handler = snackbarActionHandler;
      hideSnackbar();
      handler?.();
    });

    document.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const close = target.closest("[data-close]");
      if (close) close.closest("dialog")?.close();
    });

    imageZones.bindEvents();

    els.loadErrorReload.addEventListener("click", () => location.reload());
    els.saveExport.addEventListener("click", exportActiveTab);
    els.vaultReconnect.addEventListener("click", () => {
      runInBackground(reconnectVault(), "editor.vault");
    });

    // If closing with unsaved changes, show the browser confirmation.
    // If the user returns without closing, the export button at the bottom keeps a copy
    window.addEventListener("beforeunload", (event) => {
      captureActiveContent();
      if (revision !== savedRevision && !saveInFlight) {
        runInBackground(saveNow(), "editor.save");
      }
      const unsaved = revision !== savedRevision;
      if (unsaved && (lastSaveError !== null || saveBlocked)) {
        event.preventDefault();
      }
    });


    document.addEventListener("keydown", handleGlobalKeydown);
    document.addEventListener("keydown", tabSearch.handleFindShortcut, true);
    document.addEventListener("keydown", handleRedoShortcut, true);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && revision !== savedRevision) {
        runInBackground(saveNow(), "editor.save");
      }
      if (document.visibilityState === "visible") retryVaultNow();
    });
    window.addEventListener("online", retryVaultNow);

    window.addEventListener("pagehide", (event) => {
      captureActiveContent();
      if (revision !== savedRevision) runInBackground(saveNow(), "editor.save");

      if (event.persisted) return;
      imageZones.revokeObjectUrls();
    });

    compactQuery.addEventListener("change", () => {
      if (!compactQuery.matches) {
        closeDrawer({ restoreFocus: false });
      } else if (preferredDrawerOpen) {
        openDrawer({ persist: false });
      } else if (
        getActiveDoc() &&
        els.docRail.contains(document.activeElement)
      ) {
        requestAnimationFrame(() => els.toggleRail.focus());
      }
      applyRailLayout();
      applyView();
    });

    darkQuery.addEventListener("change", updateTheme);
  }

  // Bind ⌘Y / Ctrl+Y to redo where Chrome's menu does not take it
  function handleRedoShortcut(event) {
    if (event.defaultPrevented || event.isComposing) return;
    if (NT.ui.modifiers(event) !== "Mod") return;
    if (event.key.toLowerCase() !== "y") return;

    const target = event.target;
    const inEditor =
      target instanceof Element && Boolean(target.closest(".monaco-editor"));
    if (!inEditor || !editor) return;

    event.preventDefault();
    event.stopPropagation();
    editor.trigger("yaml-notes", "redo", null);
  }

  function handleGlobalKeydown(event) {
    if (event.defaultPrevented) return;
    if (isImeKey(event)) return;

    const mods = NT.ui.modifiers(event);
    const target = event.target;
    const inEditor =
      target instanceof Element && Boolean(target.closest(".monaco-editor"));
    const inField =
      target instanceof Element &&
      Boolean(
        target.closest(
          'input, textarea, select, [contenteditable="true"]'
        )
      );

    if (
      mods === "Mod" &&
      event.key.toLowerCase() === "s"
    ) {
      event.preventDefault();
      runInBackground(saveNow(), "editor.save");
      return;
    }

    if (anyDialogOpen()) return;
    if (menu.isOpen()) return;

    if (event.key === "Escape" && isDrawerOpen()) {
      event.preventDefault();
      closeDrawer();
      return;
    }

    if (
      mods === "Mod" &&
      event.key.toLowerCase() === "b"
    ) {
      event.preventDefault();
      toggleRailPanel();
      return;
    }

    if (
      !isDrawerOpen() &&
      mods === "Alt"
    ) {
      const match = /^Digit([1-9])$/.exec(event.code);
      if (match) {
        const doc = getActiveDoc();
        if (!doc) return;
        const tab = doc.tabs[Number(match[1]) - 1];
        if (tab) {
          event.preventDefault();
          setActiveTab(tab.id);
        }
        return;
      }
    }

    if (
      event.key === "?" &&
      (mods === "" || mods === "Shift")
    ) {
      if (inEditor || inField) return;
      event.preventDefault();
      openHelp();
      return;
    }

    if (
      event.key === "/" &&
      (mods === "" || mods === "Shift")
    ) {
      if (inEditor || inField) return;
      event.preventDefault();

      if (compactQuery.matches) {
        openDrawer();
      } else if (railCollapsed) {
        setRailCollapsed(false);
      }

      requestAnimationFrame(() => {
        els.docSearch.focus();
        els.docSearch.select();
      });
    }
  }

  /* ---------- Init ---------- */

  function updateVersion() {
    const version = globalThis.chrome?.runtime?.getManifest?.().version;
    els.appVersion.textContent = version ? t("rail.version", { version }) : t("rail.devVersion");
  }

  function applyInitialView() {
    if (state.activeDocumentId) {
      const doc = getActiveDoc();
      if (doc) {
        ensureActiveTab(doc);
        return;
      }
    }

    if (!compactQuery.matches && state.documents.length > 0) {
      state.activeDocumentId = sortedDocuments()[0].id;
    }
  }

  /* ---------- Surface (tab / side panel) and single-writer lock ---------- */

  async function detectSurface() {
    let surface = "tab";
    try {
      if (typeof chrome !== "undefined" && chrome.tabs?.getCurrent) {
        const tab = await chrome.tabs.getCurrent();
        if (tab) currentTabId = tab.id ?? null;
        else if (hasRuntime) surface = "panel";
      }
    } catch (error) {
      NT.reportError(error, { boundary: "editor.surface", level: "debug" });
    }
    document.documentElement.dataset.surface = surface;
    els.openInTab.hidden = !(surface === "panel" && hasRuntime);
  }

  async function openInTab() {
    try {
      captureActiveContent();
      // Always write so switching the open document/tab is saved too
      revision += 1;
      await saveNow();
      if (revision !== savedRevision || lastSaveError !== null) {
        showSnackbar(t("app.openInTabUnsaved"), "", null, 6000);
        return;
      }
      const response = await chrome.runtime.sendMessage({
        type: "sympl:open-in-tab",
      });
      if (response && response.ok === false) {
        throw new Error("sympl:open-in-tab failed");
      }
      window.close();
    } catch (error) {
      NT.reportError(error, { boundary: "editor.surface" });
      showSnackbar(t("app.openInTabFailed"), "", null, 6000);
    }
  }

  // Monaco focuses its internal textarea even when read-only (taps, tab switches).
  // Android raises the keyboard there, so while in view mode the textarea is readonly with inputmode="none".
  // Monaco re-applies readonly whenever options change (and removes it without domReadOnly), and rebuilds
  // the textarea on tab switches, so domReadOnly follows view mode and inputmode is re-applied on tab
  // switches and on every focus
  function applyViewModeToInput() {
    // Monaco rebuilds the textarea on every model (tab) switch, so it is looked up from editorHost each time
    const input = els.editorHost?.querySelector(".monaco-editor textarea");
    if (!input) return;
    if (viewMode) {
      input.setAttribute("inputmode", "none");
      input.setAttribute("readonly", "");
    } else {
      input.removeAttribute("inputmode");
      if (!readOnlyMode) input.removeAttribute("readonly");
    }
  }

  function setViewMode(next) {
    viewMode = next;
    editor?.updateOptions({ readOnly: readOnlyMode || viewMode, domReadOnly: viewMode });
    applyViewModeToInput();
    if (viewMode) {
      // Close the open keyboard
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    } else {
      closeDrawer({ restoreFocus: false });
      editor?.focus();
    }
  }

  function enterReadOnly() {
    if (readOnlyMode) return;
    readOnlyMode = true;
    imageZones.finishRemoval();
    imageZones.cancelResize();
    saveBlocked = true;
    clearTimeout(saveTimer);
    saveTimer = null;
    clearTimeout(vaultReloadTimer);
    vaultReloadTimer = null;
    remotePending = false;
    closeDrawer({ restoreFocus: false });
    menu.close({ restoreFocus: false });
    for (const dialog of document.querySelectorAll("dialog[open]")) {
      if (dialog !== els.lockDialog) dialog.close();
    }
    editor?.updateOptions({ readOnly: true });
    els.docTitle.readOnly = true;
    if (!els.lockDialog.open) els.lockDialog.showModal();
    els.lockReload.focus();
  }

  // Another instance took the lock (this one did not answer in time, or a flush was slow)
  async function handleLockLost() {
    if (readOnlyMode) return;
    const unsaved = stateLoaded && loadError === null && (revision !== savedRevision || vaultDirty);
    if (unsaved && vaultMode) {
      // One last save to the folder before going read-only. The host's conflict check
      // makes it safe: anything that clashes becomes a conflict copy. saveNow waits for
      // an in-flight save and must run before enterReadOnly sets saveBlocked
      try {
        await saveNow();
      } catch (error) {
        NT.reportError(error, { boundary: "editor.save", level: "warn" });
      }
    }
    // Re-check: saveNow may have kept only a browser copy
    const stillUnsaved = unsaved && (!vaultMode || revision !== savedRevision || vaultDirty);
    enterReadOnly();
    if (stillUnsaved && !vaultMode) {
      // A late write to the browser copy could overwrite the new owner's edits, so offer an export instead
      els.lockUnsaved.hidden = false;
      els.lockExport.hidden = false;
    }
  }

  async function releaseForNewerInstance() {
    // Saving before loading (empty state) could erase saved content
    if (stateLoaded && loadError === null) {
      captureActiveContent();
      // If a save is in flight, wait for it and then write the latest content again
      await saveNow();
    }
    enterReadOnly();
  }

  function bindLockUi() {
    els.lockReload.addEventListener("click", () => location.reload());
    els.lockExport.addEventListener("click", exportActiveTab);
    // Do not let Esc close it (closing would leave editing possible while read-only)
    els.lockDialog.addEventListener("cancel", (event) => event.preventDefault());
    els.openInTab.addEventListener("click", () => {
      runInBackground(openInTab(), "editor.surface");
    });
    if (hasRuntime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((message) => {
        if (
          message?.type === "sympl:take-over" &&
          document.documentElement.dataset.surface === "tab" &&
          currentTabId !== null &&
          message.tabId === currentTabId &&
          readOnlyMode
        ) {
          location.reload();
        }
      });
    }
  }

  async function init() {
    // Match shortcut labels to the OS (⌘⇧Z on macOS, Ctrl+Shift+Z on Windows / Linux)
    NT.ui.applyKeyLabels(document);
    for (const slot of document.querySelectorAll(".save-indicator")) {
      slot.replaceWith(NT.saveIcon.create());
    }
    updateVersion();
    await detectSurface();
    bindLockUi();
    await settings.load();

    const lockApi = NT.editorLock;
    if (lockApi?.create) {
      editorLock = lockApi.create({
        onRelease: releaseForNewerInstance,
        onLost: handleLockLost,
      });
      await editorLock.acquire();
    }
    // Do not miss change notifications that arrive during loading (they are processed after)
    vaultClient?.onChange(handleVaultChanged);
    state = await loadState();
    stateLoaded = true;
    applyInitialView();

    if (vaultMode) {
      updateVaultStatus(vaultReachableAtStart ? "vault" : "error");
      if (remotePending) handleVaultChanged();
      vaultClient?.onStatus(({ available, root }) => {
        if (!vaultMode) return;
        if (available) {
          vaultRoot = root || vaultRoot;
          updateVaultStatus("vault");
        } else {
          updateVaultStatus("error");
        }
      });
    } else {
      updateVaultStatus("local");
    }

    if (loadError !== null) {
      saveBlocked = true;
      setSaveStatus("error");
      els.newDoc.disabled = true;
      els.emptyNewDoc.disabled = true;
    }

    bindStaticEvents();
    renderRail();
    renderWorkspace();
    if (preferredDrawerOpen) openDrawer({ persist: false });
    applyView();
    startVaultSync();

    if (vaultImported) {
      showSnackbar(
        t("save.movedToFolder"),
        "",
        null,
        9000
      );
    }

    if (loadError !== null) {
      els.loadErrorReload.focus();
    }

    try {
      const loaded = await loadMonaco();
      monaco = loaded.monaco;
      defineThemes();
      createEditor();
      // Apply language configuration after creating the editor (it is reset during creation)
      registerYamlLanguage(loaded.yaml);
      els.editorLoading.hidden = true;
      els.editorError.hidden = true;
      syncEditorToActiveTab({ focus: false });
      renderWorkspace();
      applyView();

      if (getActiveDoc()) {
        requestAnimationFrame(() => {
          if (!isDrawerOpen()) editor?.focus();
        });
      }
    } catch (error) {
      NT.reportError(error, { boundary: "editor.monaco" });
      monaco = null;
      editor = null;
      els.editorLoading.hidden = true;
      els.editorError.hidden = false;
      // Editing is impossible, so move focus to the next available action (reload)
      els.reloadPage.focus();
    }
  }

  runInBackground(init(), "editor.init");
})();
