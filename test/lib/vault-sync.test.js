"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  RECORD_KEY,
  readRecord,
  writeRecord,
  planStartup,
  keepLocalSelection,
  retryDelay,
  knownHashes,
  savedHashes,
  submittedSnapshot,
  applySaveResult,
  structureFromState,
  structureFromSummaries,
  hashContent,
  addAltHashes,
} = require("../../lib/vault-sync.js");

const notes = (...titles) => ({
  documents: titles.map((title, index) => ({ id: `doc-${index}`, title, tabs: [] })),
  activeDocumentId: null,
});

function memoryStorage(initial = {}) {
  const values = { ...initial };
  return {
    values,
    async get(keys) {
      return { ok: true, value: Object.fromEntries(keys.filter((k) => k in values).map((k) => [k, values[k]])) };
    },
    async set(items) {
      Object.assign(values, JSON.parse(JSON.stringify(items)));
      return { ok: true, value: undefined };
    },
  };
}

const vault = (state, extra = {}) => ({
  state,
  hashes: { "tab-1": "h-folder" },
  docIds: ["doc-0"],
  root: "/notes",
  ...extra,
});

const record = (extra = {}) => ({
  root: "/notes",
  hashes: { "tab-1": "h-base" },
  docIds: ["doc-0"],
  unsynced: false,
  ...extra,
});

test("the record is written and read back", async () => {
  const storage = memoryStorage();
  await writeRecord(storage, { root: "/notes", hashes: { a: "1" }, docIds: ["d"], unsynced: true }, 42);
  assert.deepEqual((await readRecord(storage)).value, {
    root: "/notes",
    hashes: { a: "1" },
    docIds: ["d"],
    unsynced: true,
    at: 42,
    structure: null,
    altHashes: {},
  });
});

test("a missing or broken record reads as null", async () => {
  assert.equal((await readRecord(memoryStorage())).value, null);
  assert.equal((await readRecord(memoryStorage({ [RECORD_KEY]: "x" }))).value, null);
  assert.equal((await readRecord(memoryStorage({ [RECORD_KEY]: { hashes: {} } }))).value, null);
});

test("with the folder reachable, its notes are opened", () => {
  const plan = planStartup({ vault: vault(notes("folder")), mirror: notes("copy"), record: record() });
  assert.deepEqual(plan, { use: "vault", hashes: { "tab-1": "h-folder" }, docIds: ["doc-0"], structure: { docs: { "doc-0": { title: "folder", tabIds: [] } }, tabs: {} }, altHashes: {}, dirty: false });
});

test("edits the folder lacks are opened and sent against the last known base", () => {
  const plan = planStartup({
    vault: vault(notes("folder")),
    mirror: notes("copy"),
    record: record({ unsynced: true }),
  });
  assert.deepEqual(plan, { use: "mirror", hashes: { "tab-1": "h-base" }, docIds: ["doc-0"], structure: null, altHashes: {}, dirty: true });
});

test("unsynced edits meant for another folder are sent to this one without a base", () => {
  const plan = planStartup({
    vault: vault(notes("folder"), { root: "/other" }),
    mirror: notes("copy"),
    record: record({ unsynced: true }),
  });
  assert.deepEqual(plan, { use: "mirror", hashes: {}, docIds: [], structure: null, altHashes: {}, dirty: true });
});

test("the first connection moves the browser's notes into an empty folder", () => {
  assert.equal(planStartup({ vault: vault(notes()), mirror: notes("copy"), record: null }).use, "import");
  assert.equal(planStartup({ vault: vault(notes()), mirror: notes(), record: null }).use, "vault");
});

test("an empty folder is refilled from the browser even when it was used before (moved or renamed folder)", () => {
  assert.equal(planStartup({ vault: vault(notes()), mirror: notes("copy"), record: record() }).use, "import");
});

test("with the folder unreachable, the copy is opened if the folder was used", () => {
  assert.deepEqual(planStartup({ vault: null, mirror: notes("copy"), record: record() }), {
    use: "mirror",
    hashes: { "tab-1": "h-base" },
    docIds: ["doc-0"],
    structure: null,
    altHashes: {},
    dirty: false,
  });
  assert.equal(planStartup({ vault: null, mirror: notes("copy"), record: record({ unsynced: true }) }).dirty, true);
  assert.equal(planStartup({ vault: null, mirror: notes("copy"), record: null }).use, "browser");
});

test("retries back off, then settle", () => {
  assert.deepEqual([0, 1, 2, 3, 9].map(retryDelay), [5000, 15000, 60000, 180000, 180000]);
});

/* ---------- applySaveResult / knownHashes ---------- */

const mkTab = (id, content = "", title = id) => ({ id, title, content, createdAt: 1, updatedAt: 1 });
const mkState = () => ({
  documents: [
    { id: "d1", title: "d1", updatedAt: 10, activeTabId: "t1", tabs: [mkTab("t1", "a"), mkTab("t2", "b")] },
    { id: "d2", title: "d2", updatedAt: 20, activeTabId: "t3", tabs: [mkTab("t3", "c")] },
  ],
  activeDocumentId: "d2",
});
const deps = () => {
  let n = 0;
  let t = 100;
  return { createId: (prefix) => `${prefix}-new${++n}`, now: () => ++t };
};
const noEffects = { changed: false, conflictCount: 0, contentChanged: [], disposedTabIds: [] };

test("knownHashes: keeps only tab ids in the state", () => {
  const out = knownHashes(mkState(), { t1: "h1", t3: "h3", ghost: "hx" });
  assert.deepEqual(out, { t1: "h1", t3: "h3" });
  assert.deepEqual(knownHashes(mkState(), undefined), {});
});

test("applySaveResult: updated with same content only stores the hash", () => {
  const state = mkState();
  const hashes = {};
  const fx = applySaveResult(state, hashes, { updated: [{ tabId: "t1", content: "a", hash: "H" }] }, deps());
  assert.deepEqual(fx, noEffects);
  assert.deepEqual(hashes, { t1: "H" });
  assert.equal(state.documents[0].tabs[0].updatedAt, 1);
  assert.equal(state.documents[0].updatedAt, 10);
});

test("applySaveResult: updated with new content replaces it", () => {
  const state = mkState();
  const hashes = {};
  const fx = applySaveResult(state, hashes, { updated: [{ tabId: "t1", content: "new", hash: "H" }, { tabId: "zz", content: "x" }] }, deps());
  assert.deepEqual(fx, { changed: true, conflictCount: 0, contentChanged: ["t1"], disposedTabIds: [] });
  assert.equal(state.documents[0].tabs[0].content, "new");
  assert.equal(state.documents[0].tabs[0].updatedAt, 101);
  assert.equal(state.documents[0].updatedAt, 101);
  assert.deepEqual(hashes, { t1: "H" });
});

test("applySaveResult: conflict puts a copy after the tab and gives the original the folder content", () => {
  const state = mkState();
  const hashes = { t1: "old" };
  const fx = applySaveResult(state, hashes, { conflicts: [{ tabId: "t1", content: "folder", hash: "H" }] }, deps());
  const doc = state.documents[0];
  assert.deepEqual(doc.tabs.map((t) => t.id), ["t1", "tab-new1", "t2"]);
  assert.equal(doc.tabs[0].content, "folder");
  assert.equal(doc.tabs[1].content, "a");
  assert.equal(doc.tabs[1].title, "t1（競合コピー）");
  assert.equal(doc.tabs[1].createdAt, 101);
  assert.equal(doc.tabs[1].updatedAt, 102);
  assert.equal(doc.tabs[0].updatedAt, 103);
  assert.equal(doc.updatedAt, 104);
  assert.equal(doc.activeTabId, "t1");
  assert.deepEqual(hashes, { t1: "H" });
  assert.deepEqual(fx, { changed: true, conflictCount: 1, contentChanged: ["t1"], disposedTabIds: [] });
});

test("applySaveResult: conflict with deleted replaces the tab by the copy", () => {
  const state = mkState();
  const hashes = { t1: "old", t2: "h2" };
  const fx = applySaveResult(state, hashes, { conflicts: [{ tabId: "t1", deleted: true }] }, deps());
  const doc = state.documents[0];
  assert.deepEqual(doc.tabs.map((t) => t.id), ["tab-new1", "t2"]);
  assert.equal(doc.tabs[0].content, "a");
  assert.equal(doc.activeTabId, "tab-new1");
  assert.deepEqual(hashes, { t2: "h2" });
  assert.deepEqual(fx, { changed: true, conflictCount: 1, contentChanged: [], disposedTabIds: ["t1"] });
});

test("applySaveResult: removed tab moves the active tab to the previous one", () => {
  const state = mkState();
  state.documents[0].activeTabId = "t2";
  const hashes = { t2: "h2" };
  const fx = applySaveResult(state, hashes, { removed: ["t2", "nope"] }, deps());
  assert.deepEqual(state.documents[0].tabs.map((t) => t.id), ["t1"]);
  assert.equal(state.documents[0].activeTabId, "t1");
  assert.deepEqual(hashes, {});
  assert.deepEqual(fx, { changed: true, conflictCount: 0, contentChanged: [], disposedTabIds: ["t2"] });
});

test("applySaveResult: removing the first active tab falls back to the new first tab", () => {
  const state = mkState();
  applySaveResult(state, {}, { removed: ["t1"] }, deps());
  assert.equal(state.documents[0].activeTabId, "t2");
});

test("applySaveResult: last tab removed drops the doc and falls back to the most recent doc", () => {
  const state = mkState();
  const fx = applySaveResult(state, { t3: "h" }, { removed: ["t3"] }, deps());
  assert.deepEqual(state.documents.map((d) => d.id), ["d1"]);
  assert.equal(state.activeDocumentId, "d1");
  assert.deepEqual(fx.disposedTabIds, ["t3"]);
  const empty = { documents: [{ id: "d", updatedAt: 1, tabs: [mkTab("x")] }], activeDocumentId: "d" };
  applySaveResult(empty, {}, { removed: ["x"] }, deps());
  assert.equal(empty.activeDocumentId, null);
});

test("applySaveResult: removedDocuments drops docs, their hashes and models", () => {
  const state = mkState();
  state.activeDocumentId = "d1";
  const hashes = { t1: "1", t2: "2", t3: "3" };
  const fx = applySaveResult(state, hashes, { removedDocuments: ["d1", "nope"] }, deps());
  assert.deepEqual(state.documents.map((d) => d.id), ["d2"]);
  assert.equal(state.activeDocumentId, "d2");
  assert.deepEqual(hashes, { t3: "3" });
  assert.deepEqual(fx, { changed: true, conflictCount: 0, contentChanged: [], disposedTabIds: ["t1", "t2"] });
});

test("applySaveResult: malformed results change nothing", () => {
  for (const result of [null, undefined, "x", 3]) {
    const state = mkState();
    assert.deepEqual(applySaveResult(state, {}, result, deps()), noEffects);
    assert.deepEqual(state, mkState());
  }
  const state = mkState();
  const fx = applySaveResult(state, {}, { updated: 1, conflicts: "a", removed: {}, removedDocuments: null }, deps());
  assert.deepEqual(fx, noEffects);
  assert.deepEqual(state, mkState());
});

/* ---------- edits made while a save was in flight ---------- */

const sentFrom = (state, hashes = {}) => submittedSnapshot(state, hashes);

test("submittedSnapshot: records each tab's content and title, the doc ids and a copy of the hashes", () => {
  const hashes = { t1: "h1" };
  const sent = submittedSnapshot(mkState(), hashes);
  assert.deepEqual([...sent.tabs.keys()], ["t1", "t2", "t3"]);
  assert.deepEqual(sent.tabs.get("t2"), { content: "b", title: "t2" });
  assert.deepEqual(sent.docIds, ["d1", "d2"]);
  hashes.t1 = "changed";
  assert.deepEqual(sent.hashes, { t1: "h1" });
});

test("savedHashes: keeps sent tabs still on screen and flags tabs the folder added", () => {
  const state = mkState();
  const sent = sentFrom(state);
  state.documents[0].tabs.splice(1, 1); // t2 deleted meanwhile
  assert.deepEqual(savedHashes(state, { t1: "1", t2: "2", t3: "3" }, sent), {
    hashes: { t1: "1", t3: "3" },
    unknown: false,
  });
  assert.deepEqual(savedHashes(state, { t1: "1", ai: "x" }, sent), { hashes: { t1: "1" }, unknown: true });
});

test("applySaveResult: a tab edited after it was sent keeps the edit and its old hash", () => {
  const state = mkState();
  const sent = sentFrom(state, { t1: "old" });
  state.documents[0].tabs[0].content = "typed meanwhile";
  const hashes = { t1: "new" };
  const fx = applySaveResult(state, hashes, { updated: [{ tabId: "t1", content: "a", hash: "new" }] }, { ...deps(), submitted: sent });
  assert.equal(state.documents[0].tabs[0].content, "typed meanwhile");
  assert.deepEqual(hashes, { t1: "old" });
  assert.deepEqual(fx, noEffects);

  const fresh = mkState();
  const unsent = sentFrom(fresh);
  fresh.documents[0].tabs[0].content = "typed";
  const noBase = { t1: "new" };
  applySaveResult(fresh, noBase, { updated: [{ tabId: "t1", content: "a", hash: "new" }] }, { ...deps(), submitted: unsent });
  assert.deepEqual(noBase, {});
});

test("applySaveResult: a removed tab edited after it was sent stays as a conflict copy", () => {
  const state = mkState();
  const sent = sentFrom(state);
  state.documents[0].tabs[0].content = "typed meanwhile";
  const hashes = { t1: "h1", t2: "h2" };
  const fx = applySaveResult(state, hashes, { removed: ["t1"] }, { ...deps(), submitted: sent });
  const doc = state.documents[0];
  assert.deepEqual(doc.tabs.map((t) => t.id), ["tab-new1", "t2"]);
  assert.equal(doc.tabs[0].content, "typed meanwhile");
  assert.equal(doc.tabs[0].title, "t1（競合コピー）");
  assert.equal(doc.activeTabId, "tab-new1");
  assert.deepEqual(hashes, { t2: "h2" });
  assert.deepEqual(fx, { changed: true, conflictCount: 1, contentChanged: [], disposedTabIds: ["t1"] });
});

test("applySaveResult: a removed tab renamed after it was sent also stays as a copy", () => {
  const state = mkState();
  const sent = sentFrom(state);
  state.documents[0].tabs[1].title = "renamed";
  applySaveResult(state, {}, { removed: ["t2"] }, { ...deps(), submitted: sent });
  assert.deepEqual(state.documents[0].tabs.map((t) => t.title), ["t1", "renamed（競合コピー）"]);
});

test("applySaveResult: a removed tab that was not sent is left alone", () => {
  const state = mkState();
  const sent = sentFrom(state);
  state.documents[0].tabs.push(mkTab("t9", "new"));
  const fx = applySaveResult(state, {}, { removed: ["t9"] }, { ...deps(), submitted: sent });
  assert.deepEqual(state.documents[0].tabs.map((t) => t.id), ["t1", "t2", "t9"]);
  assert.deepEqual(fx, noEffects);
});

test("applySaveResult: an unchanged removed tab is still removed when submitted is given", () => {
  const state = mkState();
  const fx = applySaveResult(state, {}, { removed: ["t2"] }, { ...deps(), submitted: sentFrom(state) });
  assert.deepEqual(state.documents[0].tabs.map((t) => t.id), ["t1"]);
  assert.deepEqual(fx.disposedTabIds, ["t2"]);
});

test("applySaveResult: a removed document that got a new tab meanwhile is kept", () => {
  const state = mkState();
  const sent = sentFrom(state);
  state.documents[1].tabs.push(mkTab("t9", "new"));
  const fx = applySaveResult(state, {}, { removedDocuments: ["d2"] }, { ...deps(), submitted: sent });
  assert.deepEqual(state.documents.map((d) => d.id), ["d1", "d2"]);
  assert.deepEqual(fx, noEffects);
  applySaveResult(state, {}, { removedDocuments: ["d1"] }, { ...deps(), submitted: sent });
  assert.deepEqual(state.documents.map((d) => d.id), ["d2"]);
});

test("keepLocalSelection uses the browser's open document and tabs when the folder has them", () => {
  const tab = (id) => ({ id, title: id, content: "", createdAt: 1, updatedAt: 1 });
  const vaultState = {
    activeDocumentId: "doc-a",
    documents: [
      { id: "doc-a", activeTabId: "tab-a1", tabs: [tab("tab-a1"), tab("tab-a2")] },
      { id: "doc-b", activeTabId: "tab-b1", tabs: [tab("tab-b1")] },
    ],
  };
  const mirror = {
    activeDocumentId: "doc-b",
    documents: [
      { id: "doc-a", activeTabId: "tab-a2", tabs: [] },
      { id: "doc-b", activeTabId: "tab-gone", tabs: [] },
    ],
  };
  const state = keepLocalSelection(vaultState, mirror);
  assert.equal(state.activeDocumentId, "doc-b");
  assert.equal(state.documents[0].activeTabId, "tab-a2");
  assert.equal(state.documents[1].activeTabId, "tab-b1");

  // A document missing from the folder leaves the folder's value
  assert.equal(keepLocalSelection(state, { activeDocumentId: "doc-x", documents: [] }).activeDocumentId, "doc-b");
});

test("an unreadable record with notes in both places sends the browser copy without a base", () => {
  const plan = planStartup({
    vault: vault(notes("folder")),
    mirror: notes("copy"),
    record: null,
    recordUnreadable: true,
  });
  assert.deepEqual(plan, { use: "mirror", hashes: {}, docIds: [], structure: null, altHashes: {}, dirty: true });
});

test("roots that differ only by a trailing slash are the same folder", () => {
  const plan = planStartup({
    vault: vault(notes("folder"), { root: "/a/" }),
    mirror: notes("copy"),
    record: record({ root: "/a", unsynced: true }),
  });
  assert.deepEqual(plan, { use: "mirror", hashes: { "tab-1": "h-base" }, docIds: ["doc-0"], structure: null, altHashes: {}, dirty: true });
});

test("structureFromState and structureFromSummaries give the titles and tab order", () => {
  const state = {
    documents: [{ id: "d1", title: "Doc", tabs: [{ id: "t1", title: "A", content: "x" }, { id: "t2", title: "B" }] }],
  };
  const expected = { docs: { d1: { title: "Doc", tabIds: ["t1", "t2"] } }, tabs: { t1: { title: "A" }, t2: { title: "B" } } };
  assert.deepEqual(structureFromState(state), expected);
  assert.deepEqual(structureFromSummaries(state.documents), expected);
  assert.deepEqual(structureFromSummaries(undefined), { docs: {}, tabs: {} });
});

test("the record keeps structure and altHashes, and loosely validates them", async () => {
  const storage = memoryStorage();
  const structure = { docs: { d: { title: "T", tabIds: ["a"] } }, tabs: { a: { title: "A" } } };
  await writeRecord(storage, { root: "/n", hashes: {}, docIds: [], unsynced: false, structure, altHashes: { a: ["h1", "h2", "h3", "h4"] } });
  const read = (await readRecord(storage)).value;
  assert.deepEqual(read.structure, structure);
  assert.deepEqual(read.altHashes, { a: ["h2", "h3", "h4"] });
  assert.equal(normalizeRecordFor({ root: "/n", structure: "bad", altHashes: 5 }).structure, null);
  assert.deepEqual(normalizeRecordFor({ root: "/n", structure: "bad", altHashes: 5 }).altHashes, {});
});

function normalizeRecordFor(value) {
  return require("../../lib/vault-sync.js").normalizeRecord(value);
}

test("planStartup gives the structure and altHashes of the record, or of the folder", () => {
  const structure = { docs: {}, tabs: {} };
  const alt = { "tab-1": ["h"] };
  const mirrorPlan = planStartup({ vault: null, mirror: notes("copy"), record: record({ structure, altHashes: alt }) });
  assert.deepEqual(mirrorPlan.structure, structure);
  assert.deepEqual(mirrorPlan.altHashes, alt);
  const dropped = planStartup({
    vault: vault(notes("folder"), { root: "/other" }),
    mirror: notes("copy"),
    record: record({ unsynced: true, structure, altHashes: alt }),
  });
  assert.equal(dropped.structure, null);
  assert.deepEqual(dropped.altHashes, {});
});

test("addAltHashes keeps the last 3 distinct hashes per tab", () => {
  let alt = {};
  for (const h of ["a", "b", "c", "d", "c"]) alt = addAltHashes(alt, { t: h });
  assert.deepEqual(alt, { t: ["b", "d", "c"] });
});

test("hashContent matches node:crypto's sha256 of the UTF-8 content", async () => {
  const crypto = require("node:crypto");
  for (const text of ["", "a: 1\n", "日本語 ✓\n"]) {
    assert.equal(await hashContent(text), "sha256:" + crypto.createHash("sha256").update(text, "utf8").digest("hex"));
  }
});
