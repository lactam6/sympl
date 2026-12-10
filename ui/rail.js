/*
 * Draws the drawer's list (documents and their tabs). Filter by the search
 * query, and open only the active document at first. Expansion memory lives
 * here and is not kept while searching (clearing the search returns to the
 * original expansion). Drawing is confined by NT.ui.boundary("editor.rail",
 * ...): on failure a fallback replaces the list. It touches the reorder drag
 * (ui/rail-drag.js) only by stopping it before a redraw and dropping gone
 * tabs from the selection.
 *
 * When an edit reorders the documents, the rows slide from their old place to
 * the new one. While the list is out of sight (a closed drawer or rail) a
 * redraw waits until it shows again, after its opening transition, so the
 * move is seen; the waiting list is inert. render({ immediate: true }) draws
 * at once (the first load). The editor calls setVisible() whenever the rail
 * or drawer opens or closes.
 *
 * Dependencies come through create:
 *   els: { docList, railEmpty, docSearch, docRail }
 *   t (text), icon (builds an SVG from a name), relativeTime (update time)
 *   railDrag: the return value of NT.railDrag.create
 *   getState(): the current state ({ documents, activeDocumentId })
 *   sortedDocuments(): documents, latest update first
 *   isLoadFailed(): whether loading failed
 *   openDocument(docId, tabId?), openDocumentMenu(docId, anchor),
 *   openTabMenu(tabId, anchor, { vertical })
 *   isVisible(): whether the rail or the drawer is showing
 *   onShown(): called after a waiting redraw is drawn on opening
 *
 * Classic script. Exposes NT.rail.{create}. Needs NT.railSearch and NT.ui.
 */
(function (root) {
  "use strict";

  const NT = (root.NT = root.NT || {});

  function create({
    els,
    t,
    icon,
    relativeTime,
    railDrag,
    getState,
    sortedDocuments,
    isLoadFailed,
    openDocument,
    openDocumentMenu,
    openTabMenu,
    isVisible = () => true,
    onShown = () => {},
  }) {
    // Take the document from a screen element (a fake document in tests)
    const dom = els.docList.ownerDocument || root.document;
    // Expansion memory. Not kept while searching
    const expansion = new Map();
    // Row slides in progress, by row
    const rowAnimations = new Map();
    // The query the current rows were drawn for (a different query does not slide)
    let renderedQuery;
    // A redraw waits until the list shows
    let pending = false;
    let wasVisible = false;
    // The rail's opening transition, while it runs
    let opening;

    // Drawing is confined per region. Only the region that fails becomes a fallback
    function render({ immediate = false } = {}) {
      if (!immediate && defer()) return;
      pending = false;
      els.docList.inert = false;
      return NT.ui.boundary("editor.rail", els.docList, renderContent, {
        onRetry: render,
      });
    }

    // True when the redraw has to wait: the list has rows and is out of sight
    // or still opening
    function defer() {
      if (!els.docList.querySelector(".doc-item") || (isVisible() && !opening)) return false;
      if (isVisible() && els.docList.contains(dom.activeElement)) {
        els.docSearch.focus({ preventScroll: true });
      }
      pending = true;
      els.docList.inert = true;
      return true;
    }

    function readRows() {
      const top = els.docList.getBoundingClientRect().top;
      const scroll = els.docList.scrollTop;
      return {
        query: NT.railSearch.normalize(els.docSearch.value),
        rows: new Map([...els.docList.children].filter((row) => row.dataset.railDocId)
          .map((row) => [row.dataset.railDocId, {
            row,
            top: row.getBoundingClientRect().top - top + scroll,
          }])),
      };
    }

    function cancelAnimations() {
      for (const animation of rowAnimations.values()) animation.cancel();
      rowAnimations.clear();
    }

    // Slide each row from where it was to where it is now (FLIP).
    // resume: a slide was cut short by this redraw, so move even in the same order
    function animateOrder(previous, { resume = false } = {}) {
      const current = readRows();
      if (!previous || previous.query !== current.query) return;
      const oldOrder = [...previous.rows.keys()];
      const sameOrder = oldOrder.length === current.rows.size &&
        [...current.rows.keys()].every((id, index) => id === oldOrder[index]);
      if (sameOrder && !resume) return;

      const style = getComputedStyle(els.docList);
      const duration = parseFloat(style.getPropertyValue("--md-sys-motion-duration-short4"));
      if (!duration) return;
      const easing = style.getPropertyValue("--md-sys-motion-easing-emphasized-decelerate").trim();
      for (const [id, { row, top }] of current.rows) {
        const offset = (previous.rows.get(id)?.top ?? top) - top;
        if (Math.abs(offset) < 1) continue;
        const animation = row.animate([{ translate: `0 ${offset}px` }, { translate: "none" }], { duration, easing });
        rowAnimations.set(row, animation);
        const forget = () => {
          if (rowAnimations.get(row) === animation) rowAnimations.delete(row);
        };
        // A cancelled slide (the next redraw took over) is forgotten the same way
        animation.finished.then(forget, forget);
      }
    }

    // Called when the rail or drawer opens or closes
    function setVisible() {
      const visible = isVisible();
      if (wasVisible === visible) return;
      wasVisible = visible;
      if (visible) {
        waitForOpening();
        if (!opening && pending) render();
      } else {
        opening = undefined;
        cancelAnimations();
      }
    }

    function waitForOpening() {
      // Read the CSS transition right after the open / close attribute changed
      els.docRail.getBoundingClientRect();
      const transition = els.docRail.getAnimations()
        .find((animation) => animation.transitionProperty === "transform");
      if (!transition) return;

      opening = transition;
      function drawPending() {
        if (opening !== transition) return;
        opening = undefined;
        if (!isVisible() || !pending) return;
        render();
        onShown();
      }
      transition.finished.then(drawPending, drawPending);
    }

    function renderContent() {
      // A redraw removes the grabbed row, so stop the drag with the original order
      railDrag.cancel();
      railDrag.prune(new Set(getState().documents.flatMap((doc) => doc.tabs.map((tab) => tab.id))));
      const visible = wasVisible && isVisible();
      const previous = visible ? readRows() : null;
      if (previous) previous.query = renderedQuery;
      const resume = rowAnimations.size > 0;
      cancelAnimations();
      const query = NT.railSearch.normalize(els.docSearch.value);
      const fragment = dom.createDocumentFragment();
      const focused = focusWithin(els.docList);

      for (const doc of sortedDocuments()) {
        const result = NT.railSearch.match(doc, query);
        if (!result.visible) continue;
        const item = dom.createElement("li");
        item.className = "doc-item";
        item.dataset.railDocId = doc.id;

        const heading = dom.createElement("div");
        heading.className = "doc-item-heading";

        const disclosure = dom.createElement("button");
        disclosure.type = "button";
        disclosure.className = "icon-btn doc-disclosure";
        disclosure.dataset.railFocus = `disclosure-${doc.id}`;
        disclosure.setAttribute("aria-label", t("doc.tabsFor", { title: doc.title }));
        disclosure.append(icon("disclosure"));

        const children = dom.createElement("ul");
        children.className = "doc-children";
        children.id = `rail-tabs-${doc.id}`;
        const branch = dom.createElement("div");
        branch.className = "doc-branch";
        branch.append(children);
        disclosure.setAttribute("aria-controls", children.id);
        const setExpanded = (expanded) => {
          if (!expanded && branch.contains(dom.activeElement)) {
            disclosure.focus({ preventScroll: true });
          }
          disclosure.setAttribute("aria-expanded", String(expanded));
          branch.inert = !expanded;
          if (expanded) renderTabs(doc, children);
        };
        setExpanded(result.showMatches || (expansion.get(doc.id) ?? (doc.id === getState().activeDocumentId)));
        disclosure.addEventListener("click", () => {
          const expanded = branch.inert;
          if (!query) expansion.set(doc.id, expanded);
          setExpanded(expanded);
        });

        const button = dom.createElement("button");
        button.type = "button";
        button.className = "doc-row";
        button.dataset.docId = doc.id;
        button.dataset.railFocus = `doc-${doc.id}`;

        if (doc.id === getState().activeDocumentId) {
          button.setAttribute("aria-current", "true");
        }

        const iconWrap = dom.createElement("span");
        iconWrap.className = "doc-row-icon";
        iconWrap.append(icon("notebook"));

        const name = dom.createElement("span");
        name.className = "doc-name";
        const count = dom.createElement("span");
        count.className = "doc-count";
        count.setAttribute("aria-hidden", "true");

        button.append(iconWrap, name, count);
        button.addEventListener("click", () => openDocument(doc.id));

        const menuButton = dom.createElement("button");
        menuButton.type = "button";
        menuButton.className = "icon-btn doc-row-menu";
        menuButton.dataset.menuDocId = doc.id;
        menuButton.dataset.railFocus = `menu-${doc.id}`;
        menuButton.setAttribute("aria-haspopup", "menu");
        menuButton.setAttribute("aria-expanded", "false");
        menuButton.title = t("doc.actions");
        menuButton.append(icon("more"));
        menuButton.addEventListener("click", (event) => {
          event.stopPropagation();
          openDocumentMenu(doc.id, menuButton);
        });

        heading.append(disclosure, button, menuButton);
        item.append(heading, branch);
        updateDocRow(doc, button);
        fragment.append(item);
      }

      const empty = !fragment.firstChild;
      els.docList.replaceChildren(fragment);
      renderedQuery = query;
      restoreFocus(els.docList, focused);

      if (empty) {
        els.railEmpty.hidden = false;
        els.railEmpty.textContent =
          isLoadFailed()
            ? t("rail.loadFailed")
            : getState().documents.length === 0
              ? t("rail.empty")
              : NT.ui.searchEmptyMessage(els.docSearch.value);
      } else {
        els.railEmpty.hidden = true;
      }
      if (visible) animateOrder(previous, { resume });
    }

    function focusWithin(list) {
      const focused = dom.activeElement;
      return list.contains(focused) ? focused.dataset.railFocus : null;
    }

    function restoreFocus(list, key) {
      if (!key) return;
      list.querySelector(`[data-rail-focus="${CSS.escape(key)}"]`)
        ?.focus({ preventScroll: true });
    }

    function renderTabs(doc, list) {
      const focused = focusWithin(list);
      const fragment = dom.createDocumentFragment();
      const { tabs } = NT.railSearch.match(doc, NT.railSearch.normalize(els.docSearch.value));
      for (const tab of tabs) {
        const item = dom.createElement("li");
        item.className = "doc-tab-item";
        item.dataset.tabId = tab.id;
        const button = dom.createElement("button");
        button.type = "button";
        button.className = "doc-row doc-tab-row";
        button.dataset.railFocus = `rail-tab-${doc.id}-${tab.id}`;
        if (getState().activeDocumentId === doc.id && doc.activeTabId === tab.id) {
          button.setAttribute("aria-current", "page");
        }
        button.title = tab.title;
        const name = dom.createElement("span");
        name.className = "doc-name";
        name.textContent = tab.title;
        button.append(icon("note"), name);
        // Shift / ⌘ / Ctrl clicks select (ui/rail-drag.js); a plain click opens
        button.addEventListener("click", (event) => {
          if (railDrag.handleClick(event, tab.id)) return;
          openDocument(doc.id, tab.id);
        });
        button.addEventListener("keydown", (event) => railDrag.handleKeydown(event, tab.id));
        railDrag.decorate(item, button, tab.id);

        // The ⋮ in the same place as on a document row. Same actions as the tab strip's ⋮, in a vertical list
        const menuButton = dom.createElement("button");
        menuButton.type = "button";
        menuButton.className = "icon-btn doc-tab-menu";
        menuButton.dataset.railFocus = `rail-tab-menu-${doc.id}-${tab.id}`;
        menuButton.setAttribute("aria-haspopup", "menu");
        menuButton.setAttribute("aria-expanded", "false");
        menuButton.setAttribute("aria-label", t("tab.actionsFor", { title: tab.title }));
        menuButton.title = t("tab.actions");
        menuButton.append(icon("more"));
        menuButton.addEventListener("click", (event) => {
          event.stopPropagation();
          openTabMenu(tab.id, menuButton, { vertical: true });
        });

        item.append(button, menuButton);
        fragment.append(item);
      }
      list.replaceChildren(fragment);
      restoreFocus(list, focused);
    }

    // Redraw if that document's tabs are open in the drawer (from renderTabs in editor.js)
    function renderTabsOf(doc) {
      const list = dom.getElementById(`rail-tabs-${doc.id}`);
      if (list && !list.parentElement.inert) renderTabs(doc, list);
    }

    function updateDocRow(doc, row) {
      if (!row && defer()) return;
      row ??= els.docList.querySelector(`[data-doc-id="${CSS.escape(doc.id)}"]`);
      if (!row) return;

      row.querySelector(".doc-name").textContent = doc.title;
      row.querySelector(".doc-count").textContent = doc.tabs.length;
      row.setAttribute("aria-label", t("doc.rowLabel", { title: doc.title, count: doc.tabs.length }));
      row.title = `${doc.title}\n${relativeTime(doc.updatedAt)}`;
      row.previousElementSibling.setAttribute("aria-label", t("doc.tabsFor", { title: doc.title }));
      row.nextElementSibling.setAttribute("aria-label", t("doc.actionsFor", { title: doc.title }));
    }

    function refreshAfterRename(doc) {
      if (NT.railSearch.normalize(els.docSearch.value)) render();
      else refreshAfterEdit(doc);
    }

    // After an edit: redraw when the order of the shown documents changed (the
    // rows slide), otherwise update just that row
    function refreshAfterEdit(doc) {
      if (defer()) return;
      const query = NT.railSearch.normalize(els.docSearch.value);
      const ordered = sortedDocuments().filter((item) => NT.railSearch.match(item, query).visible);
      const rows = els.docList.children;
      if (ordered.length !== rows.length || ordered.some((item, index) => rows[index].dataset.railDocId !== item.id)) {
        render();
      } else {
        updateDocRow(doc);
      }
    }

    // Whether a redraw waits for the list to show / rows are still sliding
    function isPending() {
      return pending;
    }

    function isMoving() {
      return rowAnimations.size > 0;
    }

    // Drop the expansion memory of a deleted document
    function forget(docId) {
      expansion.delete(docId);
    }

    return {
      render, renderTabsOf, updateDocRow, refreshAfterRename, refreshAfterEdit, forget,
      setVisible, isPending, isMoving,
    };
  }

  const api = { create };
  NT.rail = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(globalThis);
