/*
 * Cross-tab search: the search box in the header, its result panel (tabs of
 * matches, scrollable results), and the highlights in the Monaco editor.
 * The decisions (matching, labels, the highlight cap) are in
 * lib/tab-search.js; this file applies them to the page and to Monaco.
 *
 * Classic script, after lib/tab-search.js. Looks up its own elements by id.
 * Monaco is created later than the search, so the editor calls
 * attachEditor() from createEditor.
 *
 * Choosing a result in the panel (↑↓ in the list, ← → to another tab of
 * results) also moves the editor behind it to that match, with the panel left
 * open. Deciding on a match (Enter in the box or on a result, a click on a
 * result) jumps there and closes the panel. Esc, ⌘F, an outside click, or its
 * button also closes it. ↓ in the search box focuses the selected result (or
 * the first); ↑ goes back from the results to the tab of results, then to the
 * box. While focus is in the box, the list shows no selection frame. While
 * choosing from the box (data-browsing on the form, no text cursor shown),
 * ← → change the tab of results and jump to its first match. Typing,
 * Backspace, a click in the box or leaving it goes back to the text.
 * ⌘F opens the search, and closes it (back to the editor) when pressed in it.
 *
 * The result panel overlays the editor without changing its scroll position.
 * A jump made while the panel is open puts the match line right below the
 * panel, and it stays there when the panel closes.
 *
 * The list scrolls through every match of the tab, but only the rows in and
 * near view exist (a virtual list): a one-letter query can match thousands of
 * times. Each row's height follows from how many preview lines it shows
 * (1 to 3), measured once per drawn list, so the list has its full height and
 * any row's place is known without building the rows before it. Rows are
 * positioned absolutely at those places. When a built row's height stops
 * matching (the text size changed), the heights are measured again. The chosen row and the focused one
 * are kept while they are out of view, so focus and the frame stay on them.
 *
 * NT.tabSearch.create(deps) returns { setOpen, refresh, renderHighlights,
 * attachEditor, bindEvents, handleFindShortcut }.
 * deps: getActiveDoc(), getActiveTab(), setActiveTab(tabId, options),
 * getEditor(), getMonaco(), getModel(tabId), isImeKey(event),
 * isFindBlocked() (a dialog or the context menu is open, or no document is
 * shown), closeDrawerForFind() (close the rail drawer on a narrow screen).
 */
(function (root) {
  "use strict";
  const { t } = root.NT?.i18n ?? require("../lib/i18n.js");

  const NT = (root.NT = root.NT || {});
  const logic = NT.tabSearch;
  // Keys that, pressed alone, do not return the box to typing
  const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Enter", "Escape", "ArrowUp", "ArrowDown", "Tab"]);

  function create(deps) {
    const $ = (id) => document.getElementById(id);
    const els = {
      docTitle: $("doc-title"),
      tabSearch: $("tab-search"),
      tabSearchInput: $("tab-search-input"),
      tabSearchCount: $("tab-search-count"),
      toggleTabSearchResults: $("toggle-tab-search-results"),
      tabSearchPrev: $("tab-search-prev"),
      tabSearchNext: $("tab-search-next"),
      tabSearchPanel: $("tab-search-panel"),
      tabSearchEmpty: $("tab-search-empty"),
      tabSearchResultTabs: $("tab-search-result-tabs"),
      tabSearchResultPane: $("tab-search-result-pane"),
      tabSearchResults: $("tab-search-results"),
      toggleTabSearch: $("toggle-tab-search"),
    };

    let tabSearchMatches = [];
    let tabSearchIndex = -1;
    let tabSearchSnapshot = null;
    let tabSearchResultTabId = null;
    let resumeResultNavigation = false;
    let tabSearchPanelOpen = false;
    let tabSearchRenderedTabs = null;
    let tabSearchRenderedResults = null;
    let tabSearchDecorations = null;
    let stopResultCarousel;
    let resultScrollFrame;
    const tabHighlightResize = new ResizeObserver(updateTabHighlight);
    let framedResult = null;
    const resultFrameResize = new ResizeObserver(updateResultFrame);
    // Re-placing rows inside the observer's callback would resize rows it watches
    // in the same pass (a "ResizeObserver loop" error), so it waits a frame
    let resultHeightsFrame;
    const resultRowResize = new ResizeObserver(() => {
      cancelAnimationFrame(resultHeightsFrame);
      resultHeightsFrame = requestAnimationFrame(checkResultHeights);
    });
    // Choosing results with ↑↓ (← → change the tab of results)
    let browsing = false;

    function setBrowsing(on) {
      browsing = on;
      if (on) els.tabSearch.dataset.browsing = "true";
      else delete els.tabSearch.dataset.browsing;
    }

    function setTabSearchOpen(open, { restoreFocus = true } = {}) {
      els.toggleTabSearch.setAttribute("aria-expanded", String(open));
      els.toggleTabSearch.setAttribute(
        "aria-label", open ? t("search.close") : t("search.toggle")
      );
      els.toggleTabSearch.title = els.toggleTabSearch.getAttribute("aria-label");
      els.tabSearch.inert = !open;
      els.docTitle.inert = open;
      if (!resumeResultNavigation) {
        tabSearchMatches = [];
        tabSearchIndex = -1;
        tabSearchSnapshot = null;
        tabSearchResultTabId = null;
      }
      tabSearchPanelOpen = open;
      tabSearchRenderedTabs = null;
      tabSearchRenderedResults = null;
      stopResultCarousel?.();
      if (!open) {
        tabHighlightResize.disconnect();
        trackResultFrame(null);
      }
      setBrowsing(false);
      if (open) {
        tabSearchResultTabId = deps.getActiveTab()?.id ?? null;
        refreshTabSearch();
        if (!revealSelectedResultTab({ focus: true })) {
          els.tabSearchInput.focus({ preventScroll: true });
          els.tabSearchInput.select();
        }
      } else if (restoreFocus) {
        els.toggleTabSearch.focus();
      }
      if (!open) tabSearchDecorations?.clear();
    }

    function refreshTabSearch({ reset = false } = {}) {
      if (els.tabSearch.inert) return;
      const activeTabId = deps.getActiveTab()?.id;
      const previous = tabSearchMatches[tabSearchIndex];
      if (reset || previous?.tabId !== activeTabId) {
        tabSearchIndex = -1;
        resumeResultNavigation = false;
      }

      const query = els.tabSearchInput.value;
      const tabs = deps.getActiveDoc()?.tabs ?? [];
      if (logic.sameSnapshot(tabSearchSnapshot, query, tabs)) {
        renderTabSearchCount();
        return;
      }
      tabSearchSnapshot = logic.makeSnapshot(query, tabs);

      const matches = logic.findMatches(tabSearchSnapshot);
      tabSearchMatches = matches;
      if (tabSearchIndex >= 0) tabSearchIndex = logic.relocate(matches, previous);
      renderTabSearchCount();
    }

    function renderTabSearchCount(direction) {
      const total = tabSearchMatches.length;
      const label = logic.countLabel(total, tabSearchIndex, Boolean(els.tabSearchInput.value));
      if (els.tabSearchCount.textContent !== label) els.tabSearchCount.textContent = label;
      els.tabSearchPrev.disabled = !total || !deps.getEditor();
      els.tabSearchNext.disabled = !total || !deps.getEditor();
      renderTabSearchPanel(direction);
      renderTabSearchHighlights();
    }

    function renderTabSearchPanel(direction) {
      const hasQuery = Boolean(els.tabSearchInput.value);
      els.toggleTabSearchResults.hidden = !hasQuery;
      els.tabSearchPanel.hidden = !hasQuery || !tabSearchPanelOpen;
      els.toggleTabSearchResults.setAttribute("aria-expanded", String(!els.tabSearchPanel.hidden));
      els.toggleTabSearchResults.setAttribute(
        "aria-label", els.tabSearchPanel.hidden ? t("search.showResults") : t("search.hideResults")
      );
      if (els.tabSearchPanel.hidden) {
        stopResultCarousel?.();
        trackResultFrame(null);
        return;
      }

      const groups = tabSearchSnapshot.groups;
      let tabIndex = groups.findIndex(({ tab }) => tab.id === tabSearchResultTabId);
      if (tabIndex === -1) {
        tabIndex = Math.max(0, groups.findIndex(({ tab }) => tab.id === deps.getActiveTab()?.id));
        tabSearchResultTabId = groups[tabIndex]?.tab.id ?? null;
      }

      els.tabSearchEmpty.hidden = groups.length > 0;
      els.tabSearchResultTabs.hidden = !groups.length;
      els.tabSearchResultPane.hidden = !groups.length;
      if (!groups.length) {
        stopResultCarousel?.();
        trackResultFrame(null);
        return;
      }

      renderTabSearchResultTabs(groups, tabIndex);
      const group = groups[tabIndex];
      if (
        tabSearchRenderedResults?.snapshot !== tabSearchSnapshot ||
        tabSearchRenderedResults?.tabIndex !== tabIndex
      ) {
        const previous = tabSearchRenderedResults;
        stopResultCarousel?.();
        const results = els.tabSearchResults;
        const style = getComputedStyle(results);
        const duration = parseFloat(style.getPropertyValue("--md-sys-motion-duration-short4"));
        const switchingTabs = previous?.snapshot === tabSearchSnapshot;
        if (duration && switchingTabs) {
          slideResultLists(direction ?? Math.sign(tabIndex - previous.tabIndex), duration, style);
        }
        if (!switchingTabs) trackResultFrame(null);
        resultRowResize.disconnect();
        els.tabSearchResults.replaceChildren();
        els.tabSearchResults.scrollTo({ top: 0, behavior: "instant" });
        tabSearchRenderedResults = layoutResults(group, tabIndex);
      }
      renderVisibleResults();

      let currentResult = null;
      for (const row of tabSearchRenderedResults.rows.values()) {
        const button = row.firstChild;
        button.disabled = !deps.getEditor();
        if (Number(button.dataset.resultIndex) === tabSearchIndex) {
          button.setAttribute("aria-current", "true");
          currentResult = button;
        } else {
          button.removeAttribute("aria-current");
        }
      }
      // No frame in the list while focus is in the search box
      trackResultFrame(document.activeElement === els.tabSearchInput ? null : currentResult);
    }

    // Where every row of the shown tab of results goes. Rows of the same number
    // of preview lines have the same height, so one row of each kind is measured
    function layoutResults(group, tabIndex) {
      const spacer = document.createElement("li");
      spacer.className = "tab-search-results-spacer";
      spacer.setAttribute("aria-hidden", "true");
      els.tabSearchResults.append(spacer);
      const rendered = { snapshot: tabSearchSnapshot, tabIndex, group, spacer, rows: new Map() };
      measureResults(rendered);
      return rendered;
    }

    // Measure one row of each preview line count and work out every row's top
    // (rendered.tops), the space between rows and the list's top padding
    function measureResults(rendered) {
      const list = els.tabSearchResults;
      const style = getComputedStyle(list);
      const { group } = rendered;
      const gap = parseFloat(style.rowGap) || 0;
      const count = group.end - group.start;
      const heights = new Map();
      const tops = new Float64Array(count + 1);
      for (let k = 0; k < count; k++) {
        const match = tabSearchMatches[group.start + k];
        const lines = previewLineCount(match);
        if (!heights.has(lines)) {
          const sample = buildTabSearchResult(match, group.start + k);
          list.append(sample);
          heights.set(lines, sample.offsetHeight);
          sample.remove();
        }
        tops[k + 1] = tops[k] + heights.get(lines) + gap;
      }
      rendered.spacer.style.height = `${Math.max(0, tops[count] - gap)}px`;
      rendered.tops = tops;
      rendered.gap = gap;
      rendered.padding = parseFloat(style.paddingTop) || 0;
    }

    // A built row whose height no longer matches its place (the text size
    // changed): measure again and move the rows, keeping the first row in view
    // where it was
    function checkResultHeights() {
      const rendered = tabSearchRenderedResults;
      if (!rendered) return;
      const { group, rows } = rendered;
      const changed = [...rows].some(([index, row]) => {
        const k = index - group.start;
        const expected = rendered.tops[k + 1] - rendered.tops[k] - rendered.gap;
        return row.offsetHeight && Math.abs(row.offsetHeight - expected) > 0.5;
      });
      if (!changed) return;
      const list = els.tabSearchResults;
      const anchor = rowAt(rendered.tops, list.scrollTop - rendered.padding);
      const within = list.scrollTop - rendered.padding - rendered.tops[anchor];
      measureResults(rendered);
      for (const [index, row] of rows) {
        row.style.top = `${rendered.padding + rendered.tops[index - group.start]}px`;
      }
      list.scrollTo({ top: rendered.padding + rendered.tops[anchor] + within, behavior: "instant" });
      renderVisibleResults();
      updateResultFrame();
    }

    // Build the rows in view and a screen above and below, plus the chosen and
    // the focused row; remove the rest
    function renderVisibleResults() {
      const rendered = tabSearchRenderedResults;
      if (!rendered) return;
      const list = els.tabSearchResults;
      const { group, tops, rows } = rendered;
      const view = list.clientHeight;
      const top = list.scrollTop - rendered.padding;
      const first = Math.max(0, rowAt(tops, top - view));
      const last = Math.min(group.end - group.start - 1, rowAt(tops, top + view * 2));
      const keep = new Set();
      for (let k = first; k <= last; k++) keep.add(group.start + k);
      if (tabSearchIndex >= group.start && tabSearchIndex < group.end) keep.add(tabSearchIndex);
      const focused = list.contains(document.activeElement)
        ? Number(document.activeElement.dataset?.resultIndex)
        : NaN;
      if (rows.has(focused)) keep.add(focused);

      for (const [index, row] of rows) {
        if (keep.has(index)) continue;
        resultRowResize.unobserve(row);
        row.remove();
        rows.delete(index);
      }
      const added = [...keep].filter((index) => !rows.has(index)).sort((a, b) => a - b);
      if (!added.length) return;
      // Insert in list order (rows are not moved, so a focused row keeps focus)
      const built = [...rows.keys()].sort((a, b) => a - b);
      let next = 0;
      const total = String(group.end - group.start);
      for (const index of added) {
        while (next < built.length && built[next] < index) next++;
        const row = buildTabSearchResult(tabSearchMatches[index], index);
        const k = index - group.start;
        row.style.top = `${rendered.padding + tops[k]}px`;
        row.setAttribute("aria-setsize", total);
        row.setAttribute("aria-posinset", String(k + 1));
        row.firstChild.disabled = !deps.getEditor();
        if (index === tabSearchIndex) row.firstChild.setAttribute("aria-current", "true");
        list.insertBefore(row, next < built.length ? rows.get(built[next]) : rendered.spacer);
        rows.set(index, row);
        resultRowResize.observe(row);
      }
    }

    // The row (0-based within the tab of results) at height y, clamped to the rows
    function rowAt(tops, y) {
      let low = 0;
      let high = tops.length - 2;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (tops[middle] <= y) low = middle;
        else high = middle - 1;
      }
      return low;
    }

    // How many lines the row's preview shows: the match line and up to one on each side
    function previewLineCount(match) {
      return Math.min(match.tab.lines.length, match.line + 1) - Math.max(0, match.line - 2);
    }

    function trackResultFrame(button) {
      if (button === framedResult) return;
      const results = els.tabSearchResults;
      const canSlide = Boolean(framedResult);
      els.tabSearchResultPane.toggleAttribute("data-current-result", Boolean(button));
      cancelAnimationFrame(resultScrollFrame);
      resultScrollFrame = undefined;
      resultFrameResize.disconnect();
      framedResult = button;
      if (!button) return;
      moveResultFrame(canSlide);
      resultFrameResize.observe(button);
      resultFrameResize.observe(results);
    }

    // The positioned box of a result: its row in the list
    function resultBox(button) {
      return button.parentElement;
    }

    function updateResultFrame() {
      if (!resultScrollFrame && framedResult?.offsetHeight) {
        const box = resultBox(framedResult);
        const top = box.offsetTop - els.tabSearchResults.scrollTop;
        setResultFrameGeometry(top, box.offsetHeight);
      }
    }

    function setResultFrameGeometry(top, height) {
      const frame = els.tabSearchResultPane.style;
      const box = resultBox(framedResult);
      frame.setProperty("--result-frame-top", `${top}px`);
      frame.setProperty("--result-frame-height", `${height}px`);
      frame.setProperty("--result-frame-left", `${box.offsetLeft}px`);
      frame.setProperty("--result-frame-width", `${box.offsetWidth}px`);
    }

    function moveResultFrame(animate) {
      if (!framedResult?.offsetHeight) return;
      const results = els.tabSearchResults;
      const box = resultBox(framedResult);
      const style = getComputedStyle(els.tabSearchResultPane);
      const duration = parseFloat(style.getPropertyValue("--md-sys-motion-duration-short4"));
      const top = box.offsetTop;
      const height = box.offsetHeight;
      const viewportHeight = results.clientHeight;
      const center = top + (height - viewportHeight) / 2;
      const targetScroll = Math.max(0, Math.min(center, results.scrollHeight - viewportHeight));
      const previousTop = parseFloat(style.getPropertyValue("--result-frame-top"));
      const targetTop = top - targetScroll;
      const startTop = Number.isFinite(previousTop) ? previousTop : targetTop;
      const startHeight = parseFloat(style.getPropertyValue("--result-frame-height")) || height;
      const startScroll = results.scrollTop;
      function update(progress) {
        results.scrollTo({ top: startScroll + (targetScroll - startScroll) * progress, behavior: "instant" });
        setResultFrameGeometry(
          startTop + (targetTop - startTop) * progress,
          startHeight + (height - startHeight) * progress
        );
      }
      if (!animate || !duration) {
        update(1);
        return;
      }
      const start = performance.now();
      function tick(now) {
        const time = Math.max(0, Math.min(1, (now - start) / duration));
        update(1 - (1 - time) ** 3);
        resultScrollFrame = time < 1 ? requestAnimationFrame(tick) : undefined;
        if (time === 1 && (box.offsetTop !== top || box.offsetHeight !== height ||
            results.clientHeight !== viewportHeight)) {
          updateResultFrame();
        }
      }
      resultScrollFrame = requestAnimationFrame(tick);
    }

    function stopResultScroll() {
      if (!resultScrollFrame || !framedResult) return;
      cancelAnimationFrame(resultScrollFrame);
      resultScrollFrame = undefined;
      updateResultFrame();
    }

    function slideResultLists(direction, duration, style) {
      const results = els.tabSearchResults;
      const scrollTop = results.scrollTop;
      const outgoing = results.cloneNode(true);
      outgoing.removeAttribute("id");
      outgoing.inert = true;
      outgoing.classList.add("tab-search-results-outgoing");
      outgoing.style.height = `${results.clientHeight}px`;
      results.before(outgoing);
      outgoing.scrollTo({ top: scrollTop, behavior: "instant" });
      const options = {
        duration,
        easing: style.getPropertyValue("--md-sys-motion-easing-emphasized-decelerate").trim(),
      };
      const exit = outgoing.animate(
        [{ transform: "none" }, { transform: `translateX(${direction * -100}%)` }],
        options
      );
      const enter = results.animate(
        [{ transform: `translateX(${direction * 100}%)` }, { transform: "none" }],
        options
      );
      function stop() {
        outgoing.remove();
        exit.cancel();
        enter.cancel();
        if (stopResultCarousel === stop) stopResultCarousel = undefined;
      }
      stopResultCarousel = stop;
      enter.finished.then(stop, stop);
    }

    function updateTabHighlight() {
      const tabs = els.tabSearchResultTabs;
      const selected = tabs.querySelector('[aria-selected="true"]');
      if (!selected?.offsetWidth) return;
      tabs.style.setProperty("--tab-highlight-left", `${selected.offsetLeft}px`);
      tabs.style.setProperty("--tab-highlight-width", `${selected.offsetWidth}px`);
    }

    function renderTabSearchResultTabs(groups, tabIndex) {
      const rebuild = tabSearchRenderedTabs !== tabSearchSnapshot;
      const tabs = els.tabSearchResultTabs;
      if (rebuild) {
        const fragment = document.createDocumentFragment();
        groups.forEach(({ tab, start, end }, index) => {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "tab-search-result-tab";
          button.id = `tab-search-result-tab-${index}`;
          button.dataset.resultTabIndex = String(index);
          button.setAttribute("role", "tab");
          button.setAttribute("aria-controls", els.tabSearchResultPane.id);
          button.setAttribute("aria-label", t("search.tabCount", { title: tab.title, count: end - start }));
          const title = document.createElement("span");
          title.className = "tab-search-result-tab-title";
          title.textContent = tab.title;
          const badge = document.createElement("span");
          badge.className = "tab-search-result-badge";
          badge.textContent = String(end - start);
          button.append(title, badge);
          fragment.append(button);
        });
        tabs.replaceChildren(fragment);
        tabSearchRenderedTabs = tabSearchSnapshot;
        tabHighlightResize.disconnect();
        for (const button of tabs.children) tabHighlightResize.observe(button);
        tabs.removeAttribute("data-highlight-motion");
      }
      const buttons = tabs.children;
      for (let index = 0; index < buttons.length; index++) {
        const selected = index === tabIndex;
        buttons[index].tabIndex = selected ? 0 : -1;
        buttons[index].setAttribute("aria-selected", String(selected));
      }
      const current = buttons[tabIndex];
      els.tabSearchResultPane.setAttribute("aria-labelledby", current.id);
      if (!rebuild) tabs.setAttribute("data-highlight-motion", "");
      updateTabHighlight();
      if (rebuild) revealSelectedResultTab({ behavior: "instant" });
    }

    function selectTabSearchResultTab(index, { focus = false, direction } = {}) {
      const group = tabSearchSnapshot.groups[index];
      if (!group) return;
      if (tabSearchResultTabId !== group.tab.id) {
        tabSearchResultTabId = group.tab.id;
        resumeResultNavigation = false;
        if (framedResult) {
          tabSearchIndex = group.start;
          renderTabSearchCount(direction);
        } else {
          renderTabSearchPanel(direction);
        }
      }
      const button = els.tabSearchResultTabs.children[index];
      if (focus) button.focus({ preventScroll: true });
      button.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" });
    }

    // Move to the next tab of results and jump to its first match. With focus on
    // a result row, focus moves to that match's row
    function stepTabSearchResultTab(direction, { focusResultRow }) {
      const groups = tabSearchSnapshot?.groups ?? [];
      if (groups.length < 2) return false;
      const current = groups.findIndex(({ tab }) => tab.id === tabSearchResultTabId);
      const index = (Math.max(0, current) + direction + groups.length) % groups.length;
      selectTabSearchResultTab(index, { direction });
      if (focusResultRow) {
        focusResult(groups[index].start);
      } else {
        browseTo(groups[index].start);
      }
      return true;
    }

    function buildTabSearchResult(match, index) {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tab-search-result";
      button.dataset.resultIndex = String(index);

      const preview = document.createElement("span");
      preview.className = "tab-search-preview";
      const { lines } = match.tab;
      for (let i = Math.max(0, match.line - 2); i < Math.min(lines.length, match.line + 1); i++) {
        const line = document.createElement("span");
        line.className = "tab-search-preview-line";
        const number = document.createElement("span");
        number.className = "tab-search-line-number";
        number.textContent = String(i + 1);
        const content = document.createElement("span");
        content.className = "tab-search-line-content";
        const text = lines[i];
        if (i === match.line - 1) {
          line.dataset.match = "true";
          const parts = logic.previewParts(text, match.column, match.length);
          const highlight = document.createElement("mark");
          highlight.className = "tab-search-mark";
          highlight.textContent = parts.mark;
          content.append(parts.head, parts.before, highlight, parts.after, parts.tail);
        } else {
          content.textContent = text.length > 104 ? `${text.slice(0, 104)}…` : text;
        }
        line.append(number, content);
        preview.append(line);
      }
      button.append(preview);
      row.append(button);
      return row;
    }

    function tabSearchRange({ line, column, length }) {
      return new (deps.getMonaco().Range)(line, column, line, column + length);
    }

    function renderTabSearchHighlights() {
      if (!tabSearchDecorations) return;
      const tabId = deps.getActiveTab()?.id;
      const model = deps.getEditor().getModel();
      if (els.tabSearch.inert || !model || deps.getModel(tabId) !== model) {
        tabSearchDecorations.clear();
        return;
      }
      const selected = tabSearchMatches[tabSearchIndex];
      const decorations = logic.highlightPlan(tabSearchMatches, selected, tabId).map(
        ({ match, className }) => ({
          range: tabSearchRange(match),
          options: { inlineClassName: className },
        })
      );
      tabSearchDecorations.set(decorations);
    }

    // Jump to a match and keep the list open. From the search box this starts
    // choosing results, so ← → work next
    function browseTo(index) {
      selectTabSearchMatch(index, { keepPanelOpen: true });
      if (tabSearchPanelOpen && tabSearchIndex >= 0 && document.activeElement === els.tabSearchInput) {
        setBrowsing(true);
      }
    }

    // Choose a result row. The editor behind moves to that match; the list stays open
    function focusResult(index) {
      if (deps.getEditor()) {
        selectTabSearchMatch(index, { keepPanelOpen: true, keepFocus: true });
      } else {
        tabSearchIndex = index;
        tabSearchPanelOpen = true;
        renderTabSearchCount();
      }
      const result = els.tabSearchResults.querySelector('[aria-current="true"]');
      result?.focus({ preventScroll: true });
    }

    // result: the focused result row. From outside the rows (the box, the tab of
    // results) go to the chosen result, or the tab's first one. ↑ on the first
    // row goes to the tab of results
    function moveResultFocus(direction, result) {
      if (!deps.getEditor()) return;
      if (!result && !tabSearchPanelOpen) setTabSearchPanelOpen(true);
      const group = tabSearchSnapshot?.groups.find(({ tab }) => tab.id === tabSearchResultTabId);
      if (!group) return;
      if (!result) {
        const selected = tabSearchIndex >= group.start && tabSearchIndex < group.end;
        focusResult(selected ? tabSearchIndex : group.start);
        return;
      }
      const index = Number(result.dataset.resultIndex) + direction;
      if (index < group.start) {
        els.tabSearchResultTabs.querySelector('[aria-selected="true"]')?.focus();
      } else if (index < group.end) {
        focusResult(index);
      }
    }

    // decide: Enter in the search box. Jump to the match and close the list
    function stepBrowse(direction, { decide = false } = {}) {
      if (!deps.getEditor()) return;
      refreshTabSearch();
      const total = tabSearchMatches.length;
      if (!total) return;
      const index = logic.stepIndex(tabSearchIndex, total, direction);
      // Enter and the previous / next buttons do not open a closed list
      if (tabSearchPanelOpen && !decide) browseTo(index);
      else selectTabSearchMatch(index);
    }

    // keepPanelOpen: keep the list open (closing it means the match is decided).
    // keepFocus: leave focus on the result row (choosing inside the list)
    function selectTabSearchMatch(index, { keepPanelOpen = false, keepFocus = false } = {}) {
      const match = tabSearchMatches[index];
      const editor = deps.getEditor();
      if (!editor || !match) return;
      // The height covered before the list closes. The match stays where the list's bottom was
      const covered = coveredHeight();
      const { tabId } = match;
      // Set these before moving the selection. Otherwise the cursor watch sees the
      // match lost, drops the frame, and the frame no longer slides between rows
      tabSearchIndex = index;
      tabSearchResultTabId = tabId;
      if (deps.getActiveTab()?.id !== tabId) deps.setActiveTab(tabId, { focus: false });
      const range = tabSearchRange(match);
      editor.setSelection(range);
      // Switching tabs swaps the model, and the cursor watch may have cleared them
      tabSearchIndex = index;
      tabSearchResultTabId = tabId;
      resumeResultNavigation = true;
      if (!keepFocus && els.tabSearchPanel.contains(document.activeElement)) els.tabSearchInput.focus();
      tabSearchPanelOpen = keepPanelOpen;
      if (!keepPanelOpen) setBrowsing(false);
      renderTabSearchCount();
      revealBelowPanel(range, covered);
    }

    // The height of the editor's top hidden by the list (0 when the list is closed)
    function coveredHeight() {
      const editor = deps.getEditor();
      if (!editor || els.tabSearchPanel.hidden || els.tabSearch.inert) return 0;
      const top = editor.getDomNode()?.getBoundingClientRect().top;
      if (top === undefined) return 0;
      return Math.max(0, Math.round(els.tabSearchPanel.getBoundingClientRect().bottom - top));
    }

    // Show the match line right below the list (covered: the height the list
    // hides), or in the middle when the list is closed. A line near the top that
    // cannot go below the list leaves the scroll at the top; no space is added
    // above the text
    function revealBelowPanel(range, covered = coveredHeight()) {
      const editor = deps.getEditor();
      const { height } = editor.getLayoutInfo();
      const lineHeight = editor.getOption(deps.getMonaco().editor.EditorOption.lineHeight);
      if (!covered || covered + lineHeight > height) {
        editor.revealRangeInCenter(range);
        return;
      }
      // Leave horizontal reveal (long lines) to Monaco; only align vertically below the list
      editor.revealRangeInCenterIfOutsideViewport(range, 1);
      const lineTop = editor.getTopForLineNumber(range.startLineNumber);
      editor.setScrollTop(Math.max(0, lineTop - covered));
    }

    function setTabSearchPanelOpen(open, { focusTab = false } = {}) {
      tabSearchPanelOpen = open;
      if (open) {
        tabSearchResultTabId = deps.getActiveTab()?.id ?? null;
      } else {
        setBrowsing(false);
      }
      renderTabSearchPanel();
      return open && revealSelectedResultTab({ focus: focusTab });
    }

    function revealSelectedResultTab({ focus = false, behavior = "auto" } = {}) {
      if (els.tabSearchPanel.hidden) return false;
      const tab = els.tabSearchResultTabs.querySelector('[aria-selected="true"]');
      if (!tab) return false;
      if (focus) tab.focus({ preventScroll: true });
      tab.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest", behavior });
      return true;
    }

    // Called once the editor exists. Connects the highlights and the cursor watch
    function attachEditor() {
      const editor = deps.getEditor();
      tabSearchDecorations = editor.createDecorationsCollection();
      editor.onDidChangeModel(renderTabSearchHighlights);
      editor.onDidChangeCursorSelection(({ selection }) => {
        const match = tabSearchMatches[tabSearchIndex];
        if (!match) return;
        if (
          match.tabId === deps.getActiveTab()?.id &&
          selection.startLineNumber === match.line &&
          selection.endLineNumber === match.line &&
          selection.startColumn === match.column &&
          selection.endColumn === match.column + match.length
        ) {
          return;
        }
        tabSearchIndex = -1;
        resumeResultNavigation = false;
        renderTabSearchCount();
      });
    }

    function bindEvents() {
      els.toggleTabSearch.addEventListener("click", () => setTabSearchOpen(els.tabSearch.inert));
      els.tabSearchInput.addEventListener("input", (event) => {
        if (event.isComposing) return;
        tabSearchPanelOpen = true;
        refreshTabSearch({ reset: true });
      });
      els.tabSearchInput.addEventListener("compositionend", () => {
        tabSearchPanelOpen = true;
        refreshTabSearch({ reset: true });
      });
      els.tabSearchInput.addEventListener("click", () => {
        if (!tabSearchPanelOpen) setTabSearchPanelOpen(true);
      });
      // A click in the box, starting IME composition or leaving the box returns to typing
      els.tabSearchInput.addEventListener("pointerdown", () => setBrowsing(false));
      els.tabSearchInput.addEventListener("compositionstart", () => setBrowsing(false));
      els.tabSearchInput.addEventListener("blur", () => setBrowsing(false));
      els.toggleTabSearchResults.addEventListener("click", () => {
        setTabSearchPanelOpen(!tabSearchPanelOpen, { focusTab: true });
      });
      document.addEventListener("click", (event) => {
        if (els.tabSearch.inert || els.tabSearchPanel.hidden) return;
        if (event.composedPath().includes(els.tabSearch)) return;
        const focusWasInPanel = els.tabSearchPanel.contains(document.activeElement);
        setTabSearchPanelOpen(false);
        if (focusWasInPanel) els.tabSearchInput.focus();
      }, true);
      els.tabSearch.addEventListener("submit", (event) => {
        event.preventDefault();
        stepBrowse(1);
      });
      els.tabSearchPrev.addEventListener("click", () => stepBrowse(-1));
      els.tabSearchResultTabs.addEventListener("click", (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const tab = target.closest("button[data-result-tab-index]");
        if (tab) selectTabSearchResultTab(Number(tab.dataset.resultTabIndex));
      });
      els.tabSearchResultTabs.addEventListener("keydown", (event) => {
        if (deps.isImeKey(event) || NT.ui.modifiers(event) !== "") return;
        const index = Number(event.target.dataset?.resultTabIndex);
        if (!Number.isInteger(index)) return;
        const total = tabSearchSnapshot.groups.length;
        const positions = {
          ArrowLeft: (index - 1 + total) % total,
          ArrowRight: (index + 1) % total,
          Home: 0,
          End: total - 1,
        };
        if (!Object.hasOwn(positions, event.key)) return;
        event.preventDefault();
        const direction = event.key === "ArrowLeft" || event.key === "Home" ? -1 : 1;
        selectTabSearchResultTab(positions[event.key], { focus: true, direction });
      });
      // A click or Enter on a result decides: jump to the match and close the list
      els.tabSearchResults.addEventListener("click", (event) => {
        const target = event.target;
        if (!(target instanceof Element)) return;
        const result = target.closest("button[data-result-index]");
        if (result) selectTabSearchMatch(Number(result.dataset.resultIndex));
      });
      // Focus in the box hides the frame; back in the list or tabs, it frames the chosen result
      els.tabSearch.addEventListener("focusin", (event) => {
        if (els.tabSearchPanel.hidden) return;
        trackResultFrame(event.target === els.tabSearchInput
          ? null
          : els.tabSearchResults.querySelector('[aria-current="true"]'));
      });
      els.tabSearchResults.addEventListener("wheel", stopResultScroll, { passive: true });
      els.tabSearchResults.addEventListener("pointerdown", stopResultScroll);
      els.tabSearchResults.addEventListener("scroll", () => {
        renderVisibleResults();
        updateResultFrame();
      }, { passive: true });
      els.tabSearch.addEventListener("keydown", (event) => {
        if (deps.isImeKey(event)) return;
        const onInput = event.target === els.tabSearchInput;
        const onPanelToggle = tabSearchPanelOpen && event.target === els.toggleTabSearchResults;
        const onResult = event.target instanceof Element && event.target.closest(".tab-search-result");
        const onResultTab = els.tabSearchResultTabs.contains(event.target);
        const plain = NT.ui.modifiers(event) === "";
        if (event.key === "Escape") {
          event.preventDefault();
          setTabSearchOpen(false);
        } else if (event.key === "Enter" && onInput) {
          event.preventDefault();
          stepBrowse(event.shiftKey ? -1 : 1, { decide: true });
        } else if (event.key === "ArrowUp" && onResultTab && plain) {
          // Up goes results → tab of results → search box
          event.preventDefault();
          setBrowsing(false);
          els.tabSearchInput.focus({ preventScroll: true });
        } else if (
          plain &&
          ((event.key === "ArrowDown" && (onInput || onPanelToggle || onResult || onResultTab)) ||
            (event.key === "ArrowUp" && onResult))
        ) {
          event.preventDefault();
          moveResultFocus(event.key === "ArrowDown" ? 1 : -1, onResult);
        } else if (
          (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
          plain &&
          ((browsing && onInput) || onResult)
        ) {
          // While choosing results (or on a result row), ← → change the tab of results
          event.preventDefault();
          stepTabSearchResultTab(event.key === "ArrowRight" ? 1 : -1, { focusResultRow: Boolean(onResult) });
        } else if (browsing && onInput && !MODIFIER_KEYS.has(event.key)) {
          // Letters, Backspace, Shift+← and so on return to typing and take effect
          setBrowsing(false);
        }
      });
    }

    // ⌘F / Ctrl+F opens the header's tab search instead of Monaco's find.
    // Pressed inside the search, it closes it and returns to the editor
    function handleFindShortcut(event) {
      if (event.defaultPrevented || event.isComposing) return;
      if (NT.ui.modifiers(event) !== "Mod") return;
      if (event.key.toLowerCase() !== "f") return;
      if (deps.isFindBlocked()) return;

      event.preventDefault();
      event.stopPropagation();

      deps.closeDrawerForFind();
      if (els.tabSearch.inert) {
        setTabSearchOpen(true);
      } else if (els.tabSearch.contains(document.activeElement)) {
        const editor = deps.getEditor();
        setTabSearchOpen(false, { restoreFocus: !editor });
        editor?.focus();
      } else if (!setTabSearchPanelOpen(true, { focusTab: true })) {
        els.tabSearchInput.focus();
        els.tabSearchInput.select();
      }
    }

    return {
      setOpen: setTabSearchOpen,
      refresh: refreshTabSearch,
      renderHighlights: renderTabSearchHighlights,
      attachEditor,
      bindEvents,
      handleFindShortcut,
    };
  }

  NT.tabSearch = Object.assign(NT.tabSearch || {}, { create });
})(globalThis);
