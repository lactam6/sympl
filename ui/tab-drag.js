/*
 * Reorder tabs in the strip by dragging.
 *
 * - Pressing a tab and moving 6px makes it a drag. The grabbed tab follows the
 *   pointer over the others, and the tabs reorder by its center (past a tab's
 *   middle, it goes on that side); the others slide to their new place.
 * - At (or beyond) the ends of the tab strip, it scrolls sideways, faster the
 *   closer to the end, so tabs that were out of sight can be reached.
 * - On release it passes the current DOM order to commitOrder(tabId, order),
 *   and the tab slides from where it was let go to its place. Losing the
 *   pointer (pointercancel) redraws with rerender(), sliding back the same way.
 * - The click right after a drag makes consumeClick() return true once, and
 *   the caller does not open the tab.
 *
 * Classic script, after lib/edge-scroll.js.
 * NT.tabDrag.create({ strip, canDrag, commitOrder, rerender, reportError })
 *   returns { bindEvents(), consumeClick() }
 *   strip: the tab strip (#tabs). Its tabs are .tab-item[data-tab-id] > button.tab
 *   canDrag(): whether a drag can start (a document is open and there are 2 or more tabs)
 *   commitOrder(tabId, order): called on release. order is the tab IDs in DOM order
 *   rerender(): the redraw on cancel
 *   reportError(error, options): where expected failures are reported
 */
(function (root) {
  "use strict";

  // Maximum width moved in one frame (px)
  const MAX_SPEED = 14;

  function create({ strip, canDrag, commitOrder, rerender, reportError }) {
    // Take document / window from a screen element (fake in tests)
    const doc = strip.ownerDocument || root.document;
    const view = doc.defaultView || root;

    let drag = null;
    let suppressClick = false;

    function handlePointerDown(event) {
      if (event.button !== 0 || event.pointerType === "touch") return;

      const target = event.target;
      if (!(target instanceof Element)) return;

      const tabButton = target.closest(".tab");
      if (!tabButton) return;

      if (!canDrag()) return;

      const item = tabButton.closest(".tab-item");
      if (!item) return;

      drag = {
        tabId: item.dataset.tabId,
        item,
        tabButton,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        x: event.clientX,
        scrollFrame: 0,
        dragging: false,
      };

      try {
        tabButton.setPointerCapture(event.pointerId);
      } catch (error) {
        // The drag still works without pointer capture
        reportError(error, { boundary: "editor.tabs", level: "debug" });
      }
    }

    function handlePointerMove(event) {
      if (!drag || event.pointerId !== drag.pointerId) return;

      if (!drag.dragging) {
        const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
        if (distance < NT.edgeScroll.DRAG_THRESHOLD) return;

        drag.dragging = true;
        // Where in the tab it was grabbed, so the tab keeps that point under the pointer
        drag.grabX = drag.startX - drag.item.getBoundingClientRect().left;
        drag.item.classList.add("dragging");
        doc.body.classList.add("tab-dragging");
      }

      event.preventDefault();
      drag.x = event.clientX;
      placeDraggedTab(event.clientX);
      updateScroll();
    }

    // Tab slides keyed by element
    const animations = new WeakMap();

    function motion() {
      const style = view.getComputedStyle(strip);
      return {
        duration: parseFloat(style.getPropertyValue("--md-sys-motion-duration-short4")),
        easing: style.getPropertyValue("--md-sys-motion-easing-emphasized-decelerate").trim(),
      };
    }

    // Show the change of place before and after update() as a sideways slide
    // (FLIP). Elements are matched by tabId, so update() may redraw the strip
    function animateTabItems(update, { skip = null } = {}) {
      const { duration, easing } = motion();
      const items = () =>
        [...strip.querySelectorAll(".tab-item")].filter((item) => item.dataset.tabId !== skip);
      if (!(duration > 0)) {
        update();
        return;
      }
      const before = new Map(items().map((item) => [item.dataset.tabId, item.getBoundingClientRect().left]));
      for (const item of items()) animations.get(item)?.cancel();
      update();
      for (const item of items()) {
        const offset = (before.get(item.dataset.tabId) ?? NaN) - item.getBoundingClientRect().left;
        if (!Number.isFinite(offset) || Math.abs(offset) < 1) continue;
        animations.set(item, item.animate([{ translate: `${offset}px 0` }, { translate: "0 0" }], { duration, easing }));
      }
    }

    // The pointer's x in the strip's content coordinates (unchanged by scrolling)
    function contentX(x) {
      const rect = strip.getBoundingClientRect();
      return x - rect.left - strip.clientLeft + strip.scrollLeft;
    }

    // Reorder the dragged tab by the pointer, and move it along with the pointer
    function placeDraggedTab(x) {
      const current = drag;
      const pointerX = contentX(x);
      const items = [...strip.querySelectorAll(".tab-item")].filter((item) => item !== current.item);
      // Decide by the grabbed tab's center. Other tabs may be sliding, so compare
      // with where they end up (offsetLeft)
      const center = pointerX - current.grabX + current.item.offsetWidth / 2;
      const reference = items.find((item) => center < item.offsetLeft + item.offsetWidth / 2) ?? null;

      const moved = reference
        ? current.item.nextElementSibling !== reference
        : strip.lastElementChild !== current.item;
      if (moved) {
        animateTabItems(() => {
          if (reference) strip.insertBefore(current.item, reference);
          else strip.append(current.item);
        }, { skip: current.tabId });
      }

      const max = Math.max(0, strip.scrollWidth - current.item.offsetWidth);
      const left = Math.min(max, Math.max(0, pointerX - current.grabX));
      current.item.style.translate = `${left - current.item.offsetLeft}px 0`;
    }

    // Sideways scroll speed for one frame (px), faster nearer the strip's end
    function scrollSpeed(x) {
      const rect = strip.getBoundingClientRect();
      const ratio = NT.edgeScroll.pressure(x, rect.left, rect.right, NT.edgeScroll.EDGE, {
        beyond: "clamp",
      });
      return Math.round(ratio * MAX_SPEED);
    }

    function updateScroll() {
      if (!drag?.dragging || drag.scrollFrame) return;
      const step = () => {
        const current = drag;
        if (!current?.dragging) return;
        current.scrollFrame = 0;
        const speed = scrollSpeed(current.x);
        if (!speed) return;
        const before = strip.scrollLeft;
        strip.scrollLeft = before + speed;
        if (strip.scrollLeft === before) return; // reached the end
        placeDraggedTab(current.x);
        current.scrollFrame = requestAnimationFrame(step);
      };
      drag.scrollFrame = requestAnimationFrame(step);
    }

    function handlePointerUp(event) {
      if (!drag || event.pointerId !== drag.pointerId) return;

      const current = drag;
      drag = null;
      cancelAnimationFrame(current.scrollFrame);

      try {
        current.tabButton.releasePointerCapture(current.pointerId);
      } catch (error) {
        // Already released is fine
        reportError(error, { boundary: "editor.tabs", level: "debug" });
      }

      doc.body.classList.remove("tab-dragging");

      if (!current.dragging) {
        current.item.classList.remove("dragging");
        return;
      }

      suppressClick = true;
      setTimeout(() => {
        suppressClick = false;
      }, 0);
      // The redraw replaces the dragged element; the new one slides from where it was let go
      const order = [...strip.querySelectorAll(".tab-item")].map((item) => item.dataset.tabId);
      animateTabItems(() => commitOrder(current.tabId, order));
    }

    function handlePointerCancel(event) {
      if (!drag || event.pointerId !== drag.pointerId) return;

      const current = drag;
      drag = null;
      cancelAnimationFrame(current.scrollFrame);
      doc.body.classList.remove("tab-dragging");

      try {
        current.tabButton.releasePointerCapture(current.pointerId);
      } catch (error) {
        // Already released is fine
        reportError(error, { boundary: "editor.tabs", level: "debug" });
      }

      if (current.dragging) animateTabItems(() => rerender());
      else current.item.classList.remove("dragging");
    }

    /** True for the click right after a drag. Consumed once when called. */
    function consumeClick() {
      const suppressed = suppressClick;
      suppressClick = false;
      return suppressed;
    }

    function bindEvents() {
      strip.addEventListener("pointerdown", handlePointerDown);
      // The dragged tab moves in the DOM on every reorder, so pointer capture
      // can be lost. Listen on window so a release outside the strip still ends it
      view.addEventListener("pointermove", handlePointerMove, { passive: false });
      view.addEventListener("pointerup", handlePointerUp);
      view.addEventListener("pointercancel", handlePointerCancel);
    }

    return { bindEvents, consumeClick };
  }

  const api = { create };
  const NT = (root.NT = root.NT || {});
  NT.tabDrag = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(globalThis);
