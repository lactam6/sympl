/*
 * Decisions of the cross-tab search (no DOM, no Monaco): finding the matches
 * in every tab, grouping them by tab, the result batch size, the count label,
 * the next / previous index, the decoration cap and the preview excerpt.
 * ui/tab-search.js applies the results to the page and to Monaco.
 *
 * Classic script, no dependencies.
 * Exposes NT.tabSearch.{RESULT_BATCH, DECORATION_LIMIT, escapeRegExp, sameSnapshot,
 * makeSnapshot, findMatches, relocate, countLabel, stepIndex, highlightPlan, previewParts}.
 * (ui/tab-search.js adds create() to the same object.)
 */
(function (root) {
  "use strict";
  const { t } = root.NT?.i18n ?? require("./i18n.js");

  // Result rows built at a time. The list still scrolls through every match
  const RESULT_BATCH = 50;
  const DECORATION_LIMIT = 2000;

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // Whether the snapshot has the same query and tab contents as before
  function sameSnapshot(snapshot, query, tabs) {
    return Boolean(
      snapshot && snapshot.query === query &&
      snapshot.tabs.length === tabs.length &&
      tabs.every((tab, i) =>
        tab.id === snapshot.tabs[i].id &&
        tab.title === snapshot.tabs[i].title &&
        tab.content === snapshot.tabs[i].content
      )
    );
  }

  function makeSnapshot(query, tabs) {
    return {
      query,
      tabs: tabs.map(({ id, title, content }) => ({ id, title, content })),
      groups: [],
    };
  }

  // Find matches in every tab of snapshot.tabs and put each tab's range in
  // snapshot.groups. Each tab gets lines. Returns the matches (tab, line, column order)
  function findMatches(snapshot) {
    const matches = [];
    const query = snapshot.query;
    if (!query) return matches;
    const pattern = new RegExp(escapeRegExp(query), "giu");
    for (const tab of snapshot.tabs) {
      const start = matches.length;
      const lines = tab.content.split(/\r\n|\r|\n/);
      tab.lines = lines;
      for (let i = 0; i < lines.length; i++) {
        for (const match of lines[i].matchAll(pattern)) {
          matches.push({
            tabId: tab.id,
            tab,
            line: i + 1,
            column: match.index + 1,
            length: match[0].length,
          });
        }
      }
      if (matches.length > start) {
        snapshot.groups.push({ tab, start, end: matches.length });
      }
    }
    return matches;
  }

  // Where the selected match is in the new list. -1 when it is gone
  function relocate(matches, previous) {
    return matches.findIndex(
      ({ tabId, line, column }) =>
        tabId === previous.tabId && line === previous.line && column === previous.column
    );
  }

  function countLabel(total, index, hasQuery) {
    return index >= 0 ? `${index + 1}/${total}` : hasQuery ? t("search.count", { count: total }) : "";
  }

  // Next / previous. Without a selection, start from the first / last
  function stepIndex(index, total, direction) {
    return index < 0
      ? (direction > 0 ? 0 : total - 1)
      : (index + direction + total) % total;
  }

  // Highlights for the text. Up to the cap for the rest, and the selected one last
  function highlightPlan(matches, selected, tabId, limit = DECORATION_LIMIT) {
    const plan = [];
    for (const match of matches) {
      if (match.tabId !== tabId || match === selected) continue;
      plan.push({ match, className: "tab-search-match" });
      if (plan.length >= limit) break;
    }
    if (selected?.tabId === tabId) {
      plan.push({ match: selected, className: "tab-search-match-current" });
    }
    return plan;
  }

  // Excerpt of a matching line: 16 characters before, up to 88 after its start
  function previewParts(text, column, length) {
    const start = column - 1;
    const excerptStart = Math.max(0, start - 16);
    const matchEnd = start + length;
    const excerptEnd = Math.min(text.length, start + 88);
    return {
      head: excerptStart ? "…" : "",
      before: text.slice(excerptStart, start),
      mark: text.slice(start, Math.min(matchEnd, excerptEnd)),
      after: text.slice(Math.min(matchEnd, excerptEnd), excerptEnd),
      tail: excerptEnd < text.length ? "…" : "",
    };
  }

  const api = {
    RESULT_BATCH, DECORATION_LIMIT, escapeRegExp, sameSnapshot, makeSnapshot,
    findMatches, relocate, countLabel, stepIndex, highlightPlan, previewParts,
  };
  const NT = (root.NT = root.NT || {});
  NT.tabSearch = Object.assign(NT.tabSearch || {}, api);
  if (typeof module === "object" && module.exports) module.exports = api;
})(globalThis);
