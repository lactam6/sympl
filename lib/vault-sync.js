/*
 * Keeping the notes safe when the folder (sympl-host's vault) cannot be
 * written. The browser keeps a copy of the notes (lib/notes-store.js) and a
 * record of how that copy stands against the folder:
 *
 *   notes.v2.vaultSync = { root, hashes, docIds, unsynced, at }
 *
 * - After every save to or load from the folder, the copy is the folder's
 *   notes (unsynced: false); hashes and docIds are the folder's, the base for
 *   the next save's conflict check.
 * - When a save to the folder fails, the notes go to the copy instead
 *   (unsynced: true) and hashes / docIds stay the folder's last known ones,
 *   so the edits are sent with the usual conflict check once it connects.
 * - The record's existence also says the folder has been used: when the
 *   folder is unreachable at start, the copy is opened, not the notes the
 *   browser had before the folder was connected.
 *
 * Classic script, after lib/errors.js and lib/storage.js.
 * Also holds the pure decisions of applying a folder save result to the
 * notes (knownHashes, applySaveResult); the editor applies the effects
 * (Monaco models, UI) itself.
 *
 * A save is in flight while the writer keeps typing, so its result can be
 * older than the notes it lands on. The editor passes what it sent
 * (submitted: the tabs' content and title, and the hashes) so that an edit
 * made meanwhile is neither overwritten nor deleted: it goes out with the
 * next save, or stays as a conflict copy.
 *
 * Exposes NT.vaultSync.{RECORD_KEY, readRecord, writeRecord, planStartup,
 * keepLocalSelection, retryDelay, knownHashes, savedHashes, submittedSnapshot,
 * applySaveResult}.
 */
(function (root) {
  "use strict";
  const { t } = root.NT?.i18n ?? require("./i18n.js");

  const RECORD_KEY = "notes.v2.vaultSync";
  const RETRY_DELAYS = [5000, 15000, 60000];
  const RETRY_LATER = 180000;

  const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

  function normalizeRecord(value) {
    if (!isObject(value) || typeof value.root !== "string") return null;
    return {
      root: value.root,
      hashes: isObject(value.hashes) ? value.hashes : {},
      docIds: Array.isArray(value.docIds) ? value.docIds.filter((id) => typeof id === "string") : [],
      unsynced: value.unsynced === true,
      at: Number.isFinite(value.at) ? value.at : 0,
    };
  }

  /** Result<record | null>. */
  async function readRecord(storage) {
    const read = await storage.get([RECORD_KEY]);
    if (!read.ok) return read;
    return { ok: true, value: normalizeRecord(read.value?.[RECORD_KEY]) };
  }

  /** Result<undefined>. */
  function writeRecord(storage, { root: vaultRoot, hashes, docIds, unsynced }, now = Date.now()) {
    return storage.set({
      [RECORD_KEY]: {
        root: vaultRoot,
        hashes: { ...(hashes || {}) },
        docIds: [...(docIds || [])],
        unsynced: Boolean(unsynced),
        at: now,
      },
    });
  }

  /**
   * What to open at start.
   *   vault:  null when the folder is unreachable, else { state, hashes, docIds, root }
   *   mirror: the browser's notes (normalized state)
   *   record: the sync record, or null
   * Returns { use, hashes, docIds, dirty }:
   *   use "vault"   … the folder's notes
   *   use "mirror"  … the browser's copy; dirty: it has edits the folder lacks
   *   use "import"  … the folder is empty and was never used: move the
   *                   browser's notes into it (first connection)
   *   use "browser" … no folder, never used one: the browser's notes
   */
  function planStartup({ vault, mirror, record }) {
    const mirrorHasNotes = (mirror?.documents?.length ?? 0) > 0;
    if (!vault) {
      if (!record) return { use: "browser", hashes: {}, docIds: [], dirty: false };
      return { use: "mirror", hashes: record.hashes, docIds: record.docIds, dirty: record.unsynced };
    }
    if (record?.unsynced && record.root === vault.root && mirrorHasNotes) {
      return { use: "mirror", hashes: record.hashes, docIds: record.docIds, dirty: true };
    }
    if (!record && vault.state.documents.length === 0 && mirrorHasNotes) {
      return { use: "import", hashes: {}, docIds: [], dirty: false };
    }
    return { use: "vault", hashes: vault.hashes, docIds: vault.docIds, dirty: false };
  }

  /**
   * The open document and tabs are per device. sympl-host writes index.json
   * only when its structure (which tabs belong where, their order and titles)
   * changes, so the values left in the folder can be stale. Use the browser's
   * copy, but only for ids the folder also has. Changes state in place and
   * returns it.
   */
  function keepLocalSelection(state, mirror) {
    if (!state || !mirror) return state;
    const activeTabs = new Map((mirror.documents || []).map((doc) => [doc.id, doc.activeTabId]));
    for (const doc of state.documents || []) {
      const tabId = activeTabs.get(doc.id);
      if (tabId && doc.tabs.some((tab) => tab.id === tabId)) doc.activeTabId = tabId;
    }
    if ((state.documents || []).some((doc) => doc.id === mirror.activeDocumentId)) {
      state.activeDocumentId = mirror.activeDocumentId;
    }
    return state;
  }

  /** Wait before the attempt-th retry (0-based) to reach the folder. */
  function retryDelay(attempt) {
    return RETRY_DELAYS[attempt] ?? RETRY_LATER;
  }

  /** New hashes with hashes of tabs the editor does not know (added by the AI) removed. */
  function knownHashes(state, hashes) {
    const known = new Set((state?.documents || []).flatMap((doc) => doc.tabs.map((tab) => tab.id)));
    const out = {};
    for (const [tabId, hash] of Object.entries(hashes || {})) {
      if (known.has(tabId)) out[tabId] = hash;
    }
    return out;
  }

  /** What was sent to save: per-tab { content, title } and a copy of the hashes at that time. */
  function submittedSnapshot(state, hashes) {
    return {
      tabs: new Map((state?.documents || []).flatMap((doc) =>
        doc.tabs.map((tab) => [tab.id, { content: tab.content, title: tab.title }])
      )),
      docIds: (state?.documents || []).map((doc) => doc.id),
      hashes: { ...(hashes || {}) },
    };
  }

  /**
   * The hashes from a save result to use as the base of the next save. Keep only
   * tabs that were sent and are still on screen. A hash for a tab that was not sent
   * was added on the folder side during the save (by the AI, etc.), so unknown: true asks for a reload.
   */
  function savedHashes(state, resultHashes, submitted) {
    const known = new Set((state?.documents || []).flatMap((doc) => doc.tabs.map((tab) => tab.id)));
    const hashes = {};
    let unknown = false;
    for (const [tabId, hash] of Object.entries(resultHashes || {})) {
      if (!submitted.tabs.has(tabId)) unknown = true;
      else if (known.has(tabId)) hashes[tabId] = hash;
    }
    return { hashes, unknown };
  }

  function findTab(state, tabId) {
    for (const doc of state.documents) {
      const tab = doc.tabs.find((candidate) => candidate.id === tabId);
      if (tab) return { doc, tab };
    }
    return null;
  }

  /**
   * Apply a folder save result to the notes. Rewrites state and hashes in place and
   * returns the result for the editor to apply to Monaco and the UI.
   *   createId(prefix) / now() are passed by the caller.
   *   With submitted (submittedSnapshot), tabs changed after sending are protected:
   *   - updated: a tab edited after sending is not overwritten with the folder's content.
   *     Its hash is restored to the pre-send one and the edit goes out with the next save
   *   - removed: tabs not sent (created during the save) are not deleted.
   *     Tabs edited after sending are kept as conflict copies
   *   - removedDocuments: documents with unsent tabs are not deleted
   * Returns { changed, conflictCount, contentChanged, disposedTabIds }
   *   conflictCount … number of conflicts (the count in result.conflicts plus tabs
   *     turned into conflict copies; includes those that could not be applied)
   *   contentChanged … ids of tabs replaced with the folder's content
   *   disposedTabIds … ids of tabs gone from state
   */
  function applySaveResult(state, hashes, result, { createId, now, submitted = null }) {
    const effects = { changed: false, conflictCount: 0, contentChanged: [], disposedTabIds: [] };
    if (!isObject(result)) return effects;

    const list = (value) => (Array.isArray(value) ? value : []);
    const updated = list(result.updated);
    const conflicts = list(result.conflicts);
    const removed = list(result.removed);
    const removedDocuments = list(result.removedDocuments);
    effects.conflictCount = conflicts.length;

    const latestDocumentId = () =>
      [...state.documents].sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id ?? null;

    const setContent = (tab, content, hash) => {
      tab.content = content;
      tab.updatedAt = now();
      if (hash) hashes[tab.id] = hash;
      effects.contentChanged.push(tab.id);
    };

    const conflictCopy = (tab) => ({
      id: createId("tab"),
      title: t("tab.conflictCopy", { title: tab.title }),
      content: tab.content,
      createdAt: now(),
      updatedAt: now(),
    });

    for (const entry of updated) {
      const found = findTab(state, entry.tabId);
      if (!found) continue;
      if (submitted && found.tab.content !== submitted.tabs.get(entry.tabId)?.content) {
        const previous = submitted.hashes[entry.tabId];
        if (previous) hashes[entry.tabId] = previous;
        else delete hashes[entry.tabId];
        continue;
      }
      if (found.tab.content !== entry.content) {
        setContent(found.tab, entry.content ?? "", entry.hash);
        found.doc.updatedAt = Math.max(found.doc.updatedAt, found.tab.updatedAt);
        effects.changed = true;
      } else if (entry.hash) {
        hashes[entry.tabId] = entry.hash;
      }
    }

    for (const entry of conflicts) {
      const found = findTab(state, entry.tabId);
      if (!found) continue;
      const { doc, tab } = found;
      const index = doc.tabs.findIndex((candidate) => candidate.id === tab.id);
      if (index < 0) continue;

      const copy = conflictCopy(tab);

      if (entry.deleted) {
        effects.disposedTabIds.push(tab.id);
        delete hashes[tab.id];
        doc.tabs.splice(index, 1, copy);
        if (doc.activeTabId === tab.id) doc.activeTabId = copy.id;
      } else {
        setContent(tab, entry.content ?? "", entry.hash);
        doc.tabs.splice(index + 1, 0, copy);
      }

      doc.updatedAt = now();
      effects.changed = true;
    }

    for (const tabId of removed) {
      const found = findTab(state, tabId);
      if (!found) continue;
      const { doc } = found;
      const index = doc.tabs.findIndex((tab) => tab.id === tabId);
      if (index < 0) continue;

      if (submitted) {
        const sent = submitted.tabs.get(tabId);
        if (!sent) continue;
        const { tab } = found;
        if (tab.content !== sent.content || tab.title !== sent.title) {
          const copy = conflictCopy(tab);
          effects.disposedTabIds.push(tabId);
          delete hashes[tabId];
          doc.tabs.splice(index, 1, copy);
          if (doc.activeTabId === tabId) doc.activeTabId = copy.id;
          doc.updatedAt = now();
          effects.conflictCount += 1;
          effects.changed = true;
          continue;
        }
      }

      effects.disposedTabIds.push(tabId);
      doc.tabs.splice(index, 1);
      delete hashes[tabId];

      if (doc.tabs.length === 0) {
        const docIndex = state.documents.findIndex((candidate) => candidate.id === doc.id);
        if (docIndex >= 0) state.documents.splice(docIndex, 1);
        if (state.activeDocumentId === doc.id) state.activeDocumentId = latestDocumentId();
      } else if (doc.activeTabId === tabId) {
        doc.activeTabId = doc.tabs[Math.max(0, index - 1)]?.id ?? doc.tabs[0].id;
      }
      effects.changed = true;
    }

    for (const docId of removedDocuments) {
      const index = state.documents.findIndex((doc) => doc.id === docId);
      if (index < 0) continue;
      if (submitted && state.documents[index].tabs.some((tab) => !submitted.tabs.has(tab.id))) continue;
      const [doc] = state.documents.splice(index, 1);
      for (const tab of doc.tabs) {
        effects.disposedTabIds.push(tab.id);
        delete hashes[tab.id];
      }
      if (state.activeDocumentId === docId) state.activeDocumentId = latestDocumentId();
      effects.changed = true;
    }

    return effects;
  }

  const api = {
    RECORD_KEY,
    readRecord,
    writeRecord,
    planStartup,
    keepLocalSelection,
    retryDelay,
    normalizeRecord,
    knownHashes,
    savedHashes,
    submittedSnapshot,
    applySaveResult,
  };
  const NT = (root.NT = root.NT || {});
  NT.vaultSync = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(globalThis);
