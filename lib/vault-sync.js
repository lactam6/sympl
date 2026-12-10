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

  const MAX_ALT_HASHES = 3;

  // Loose validation of the optional structure: { docs: {id: {title, tabIds}}, tabs: {id: {title}} }
  function normalizeStructure(value) {
    if (!isObject(value) || !isObject(value.docs) || !isObject(value.tabs)) return null;
    const docs = {};
    const tabs = {};
    for (const [id, doc] of Object.entries(value.docs)) {
      if (isObject(doc) && typeof doc.title === "string" && Array.isArray(doc.tabIds)) {
        docs[id] = { title: doc.title, tabIds: doc.tabIds.filter((x) => typeof x === "string") };
      }
    }
    for (const [id, tab] of Object.entries(value.tabs)) {
      if (isObject(tab) && typeof tab.title === "string") tabs[id] = { title: tab.title };
    }
    return { docs, tabs };
  }

  // { tabId: [hash...] }, at most MAX_ALT_HASHES (the newest) per tab
  function normalizeAltHashes(value) {
    const out = {};
    if (!isObject(value)) return out;
    for (const [id, list] of Object.entries(value)) {
      if (!Array.isArray(list)) continue;
      const hashes = list.filter((x) => typeof x === "string").slice(-MAX_ALT_HASHES);
      if (hashes.length > 0) out[id] = hashes;
    }
    return out;
  }

  /** The titles and tab order of a state, in the shape sent as baseStructure. */
  function structureFromState(state) {
    const docs = {};
    const tabs = {};
    for (const doc of state?.documents || []) {
      docs[doc.id] = { title: doc.title, tabIds: doc.tabs.map((tab) => tab.id) };
      for (const tab of doc.tabs) tabs[tab.id] = { title: tab.title };
    }
    return { docs, tabs };
  }

  /** Same, from a save result's documents (summaryDoc: id, title, tabs[{id, title}]). */
  // knownTabIds (optional Set): keep only tabs the editor has. A tab the folder
  // added meanwhile must not be listed as one the editor knew, or the next
  // save would read its absence as a deletion.
  function structureFromSummaries(documents, knownTabIds = null) {
    const list = Array.isArray(documents) ? documents : [];
    if (!knownTabIds) return structureFromState({ documents: list });
    return structureFromState({
      documents: list.map((doc) => ({ ...doc, tabs: (doc.tabs || []).filter((tab) => knownTabIds.has(tab.id)) })),
    });
  }

  /** "sha256:" + hex of the UTF-8 content (the format of the host's hashContent). */
  async function hashContent(content) {
    const bytes = new TextEncoder().encode(String(content ?? ""));
    const digest = await root.crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    return `sha256:${hex}`;
  }

  /**
   * Add the hashes of content submitted in a save whose outcome is unknown.
   * Returns new { tabId: [hash...] } with at most the last 3 per tab.
   */
  function addAltHashes(alt, additions) {
    const out = normalizeAltHashes(alt);
    for (const [id, hash] of Object.entries(additions || {})) {
      const list = (out[id] || []).filter((h) => h !== hash);
      list.push(hash);
      out[id] = list.slice(-MAX_ALT_HASHES);
    }
    return out;
  }

  function normalizeRecord(value) {
    if (!isObject(value) || typeof value.root !== "string") return null;
    return {
      root: value.root,
      hashes: isObject(value.hashes) ? value.hashes : {},
      docIds: Array.isArray(value.docIds) ? value.docIds.filter((id) => typeof id === "string") : [],
      unsynced: value.unsynced === true,
      at: Number.isFinite(value.at) ? value.at : 0,
      structure: normalizeStructure(value.structure),
      altHashes: normalizeAltHashes(value.altHashes),
    };
  }

  /** Result<record | null>. */
  async function readRecord(storage) {
    const read = await storage.get([RECORD_KEY]);
    if (!read.ok) return read;
    return { ok: true, value: normalizeRecord(read.value?.[RECORD_KEY]) };
  }

  /** Result<undefined>. */
  function writeRecord(
    storage,
    { root: vaultRoot, hashes, docIds, unsynced, structure = null, altHashes = null },
    now = Date.now()
  ) {
    return storage.set({
      [RECORD_KEY]: {
        root: vaultRoot,
        hashes: { ...(hashes || {}) },
        docIds: [...(docIds || [])],
        unsynced: Boolean(unsynced),
        at: now,
        structure: normalizeStructure(structure),
        altHashes: normalizeAltHashes(altHashes),
      },
    });
  }

  /** Compare save locations ignoring trailing slashes (and nothing fancier). */
  function sameRoot(a, b) {
    const strip = (value) => String(value || "").replace(/[\\/]+$/, "");
    return strip(a) === strip(b);
  }

  /**
   * What to open at start.
   *   vault:  null when the folder is unreachable, else { state, hashes, docIds, root }
   *   mirror: the browser's notes (normalized state)
   *   record: the sync record, or null
   *   recordUnreadable: reading the record failed (record is null but may exist)
   * Returns { use, hashes, docIds, structure, altHashes, dirty }
 * (structure: the base titles / tab order for the save; altHashes: hashes of
 * content submitted in saves whose outcome is unknown):
   *   use "vault"   ... the folder's notes
   *   use "mirror"  ... the browser's copy; dirty: it has edits the folder lacks
   *   use "import"  ... the folder is reachable but EMPTY while the browser has
   *                     notes (first connection, or the folder was moved or
   *                     renamed and the host created an empty one): move the
   *                     browser's notes into it, whatever the record says
   *   use "browser" ... no folder, never used one: the browser's notes
   */
  function planStartup({ vault, mirror, record, recordUnreadable = false }) {
    const mirrorHasNotes = (mirror?.documents?.length ?? 0) > 0;
    if (!vault) {
      if (!record) return { use: "browser", hashes: {}, docIds: [], structure: null, altHashes: {}, dirty: false };
      return {
        use: "mirror",
        hashes: record.hashes,
        docIds: record.docIds,
        structure: record.structure ?? null,
        altHashes: record.altHashes ?? {},
        dirty: record.unsynced,
      };
    }
    if (vault.state.documents.length === 0 && mirrorHasNotes) {
      return { use: "import", hashes: {}, docIds: [], structure: null, altHashes: {}, dirty: false };
    }
    if (mirrorHasNotes && (recordUnreadable || record?.unsynced)) {
      if (record?.unsynced && !recordUnreadable && sameRoot(record.root, vault.root)) {
        return {
          use: "mirror",
          hashes: record.hashes,
          docIds: record.docIds,
          structure: record.structure ?? null,
          altHashes: record.altHashes ?? {},
          dirty: true,
        };
      }
      // The saved base hashes refer to another folder (or are unknown). Sending
      // them would make the host think the editor deleted every tab it lacks,
      // so drop the base: the host then writes unknown tabs as new and turns
      // differing ones into conflict copies, deleting nothing.
      return { use: "mirror", hashes: {}, docIds: [], structure: null, altHashes: {}, dirty: true };
    }
    return {
      use: "vault",
      hashes: vault.hashes,
      docIds: vault.docIds,
      structure: structureFromState(vault.state),
      altHashes: {},
      dirty: false,
    };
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
    structureFromState,
    structureFromSummaries,
    hashContent,
    addAltHashes,
    knownHashes,
    savedHashes,
    submittedSnapshot,
    applySaveResult,
  };
  const NT = (root.NT = root.NT || {});
  NT.vaultSync = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(globalThis);
