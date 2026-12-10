"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("../../lib/tab-search.js");

const tabs = [
  { id: "a", title: "A", content: "foo bar\nFoo\r\nnone" },
  { id: "b", title: "B", content: "nothing" },
  { id: "c", title: "C", content: "xfoofoo" },
];

function search(query, list = tabs) {
  const snapshot = ts.makeSnapshot(query, list);
  const matches = ts.findMatches(snapshot);
  return { snapshot, matches };
}

test("finds matches in every tab, in tab / line / column order, ignoring case", () => {
  const { snapshot, matches } = search("foo");
  assert.deepEqual(
    matches.map(({ tabId, line, column, length }) => [tabId, line, column, length]),
    [["a", 1, 1, 3], ["a", 2, 1, 3], ["c", 1, 2, 3], ["c", 1, 5, 3]]
  );
  assert.equal(matches[0].tab, snapshot.tabs[0]);
  assert.deepEqual(snapshot.tabs[0].lines, ["foo bar", "Foo", "none"]);
});

test("groups matches by tab and skips tabs without a match", () => {
  const { snapshot } = search("foo");
  assert.deepEqual(
    snapshot.groups.map(({ tab, start, end }) => [tab.id, start, end]),
    [["a", 0, 2], ["c", 2, 4]]
  );
});

test("an empty query finds nothing; regex characters are literal", () => {
  assert.deepEqual(search("").matches, []);
  const { matches } = search("a.b", [{ id: "x", title: "x", content: "a.b axb" }]);
  assert.equal(matches.length, 1);
});

test("snapshot snaps back only when query and tabs are unchanged", () => {
  const { snapshot } = search("foo");
  assert.equal(ts.sameSnapshot(snapshot, "foo", tabs), true);
  assert.equal(ts.sameSnapshot(snapshot, "fo", tabs), false);
  assert.equal(ts.sameSnapshot(null, "foo", tabs), false);
  assert.equal(ts.sameSnapshot(snapshot, "foo", tabs.slice(0, 2)), false);
  assert.equal(ts.sameSnapshot(snapshot, "foo", [{ ...tabs[0], content: "x" }, tabs[1], tabs[2]]), false);
  assert.equal(ts.sameSnapshot(snapshot, "foo", [{ ...tabs[0], title: "Z" }, tabs[1], tabs[2]]), false);
});

test("relocate finds the previous match by tab, line and column", () => {
  const { matches } = search("foo");
  assert.equal(ts.relocate(matches, { tabId: "c", line: 1, column: 5 }), 3);
  assert.equal(ts.relocate(matches, { tabId: "c", line: 2, column: 5 }), -1);
});

test("count label", () => {
  assert.equal(ts.countLabel(5, 1, true), "2/5");
  assert.equal(ts.countLabel(5, -1, true), "5件");
  assert.equal(ts.countLabel(0, -1, true), "0件");
  assert.equal(ts.countLabel(0, -1, false), "");
});

test("stepIndex wraps and starts from the ends when nothing is selected", () => {
  assert.equal(ts.stepIndex(-1, 4, 1), 0);
  assert.equal(ts.stepIndex(-1, 4, -1), 3);
  assert.equal(ts.stepIndex(3, 4, 1), 0);
  assert.equal(ts.stepIndex(0, 4, -1), 3);
  assert.equal(ts.stepIndex(1, 4, 1), 2);
});

test("highlightPlan: only the active tab, selected last, capped", () => {
  const { matches } = search("foo");
  const selected = matches[3];
  const plan = ts.highlightPlan(matches, selected, "c");
  assert.deepEqual(
    plan.map(({ match, className }) => [matches.indexOf(match), className]),
    [[2, "tab-search-match"], [3, "tab-search-match-current"]]
  );
  assert.deepEqual(ts.highlightPlan(matches, undefined, "b"), []);
  // If the selection is in another tab, no selection highlight is added
  assert.equal(ts.highlightPlan(matches, matches[0], "c").length, 2);
  const many = Array.from({ length: 5 }, (_, i) => ({ tabId: "a", line: i + 1, column: 1, length: 1 }));
  const capped = ts.highlightPlan(many, many[4], "a", 2);
  assert.deepEqual(capped.map((p) => p.className), ["tab-search-match", "tab-search-match", "tab-search-match-current"]);
  assert.equal(ts.DECORATION_LIMIT, 2000);
});

test("previewParts cuts the excerpt around the match", () => {
  assert.deepEqual(ts.previewParts("abc foo def", 5, 3), {
    head: "", before: "abc ", mark: "foo", after: " def", tail: "",
  });
  const long = "x".repeat(30) + "foo" + "y".repeat(100);
  const parts = ts.previewParts(long, 31, 3);
  assert.equal(parts.head, "…");
  assert.equal(parts.before, "x".repeat(16));
  assert.equal(parts.mark, "foo");
  assert.equal(parts.after.length, 88 - 3);
  assert.equal(parts.tail, "…");
});
