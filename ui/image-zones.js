/*
 * Pasted images in the editor. An image is one line of the note
 * ("# yaml-image://<id>?w=<width>"); the picture is shown under that line in a
 * Monaco view zone, with buttons to enlarge (preview dialog), delete and
 * resize it. Pasting is handled by ui/image-paste.js; records are loaded from
 * lib/image-store.js.
 *
 * Classic script, after lib/image-store.js and ui/image-paste.js. Finds the preview dialog
 * (#image-preview-dialog) by id.
 * Exposes NT.imageZones.create(deps), deps:
 *   getEditor, getMonaco, getTabId, isReadOnly (getters of editor.js state),
 *   host (the editor's element), vaultClient, now, showSnackbar, icon,
 *   isImeKey, runInBackground.
 * Returns { schedule(delay), clear(), handleLayout(contentWidth),
 *   cancelResize(), finishRemoval(), bindEvents(), revokeObjectUrls() }.
 */
(function (root) {
  "use strict";
  const { t } = root.NT?.i18n ?? require("../lib/i18n.js");

  const NT = (root.NT = root.NT || {});

  function create(deps) {
    const {
      getEditor, getMonaco, getTabId, isReadOnly, host,
      showSnackbar, icon, isImeKey, runInBackground, reportError,
    } = deps;
    const images = NT.imageStore;
    const { IMAGE_MIN_WIDTH, IMAGE_ZONE_PADDING, imageReferenceKey } = images;
    const store = images.create({ vaultClient: deps.vaultClient, now: deps.now });

    const imageObjectUrls = new Map();
    let imageZoneIds = [];
    let imageZoneGeneration = 0;
    let imageZoneTimer = null;
    let lastImageContentWidth = 0;
    let lastImageZoneSignature = "";
    let cancelImageResize = null;
    const enteringImageIds = new Set();
    let finishImageRemoval = null;

    const paste = NT.imagePaste.create({
      store, getEditor, getMonaco, getTabId, isReadOnly, runInBackground, showSnackbar, reportError,
      markEntering: (ids) => {
        for (const id of ids) enteringImageIds.add(id);
      },
      schedule: (delay) => scheduleImageZones(delay),
    });

    let cancelImagePreviewExit = null;
    let imagePreviewOpener = null;
    const previewDialog = document.getElementById("image-preview-dialog");
    const previewImage = document.getElementById("image-preview-image");
    const previewClose = document.getElementById("image-preview-close");

    function scanImageReferences(model) {
      return images.scanImageReferences(model.getLinesContent());
    }

    function getImageObjectUrl(record) {
      if (!record?.blob) return "";

      let url = imageObjectUrls.get(record.id);
      if (!url) {
        url = URL.createObjectURL(record.blob);
        imageObjectUrls.set(record.id, url);
      }
      return url;
    }

    function revokeObjectUrls() {
      for (const url of imageObjectUrls.values()) {
        URL.revokeObjectURL(url);
      }
      imageObjectUrls.clear();
    }

    function scheduleImageZones(delay = 220) {
      clearTimeout(imageZoneTimer);
      imageZoneTimer = setTimeout(() => {
        imageZoneTimer = null;
        runInBackground(refreshImageZones(), "editor.images");
      }, delay);
    }

    function clearImageZones() {
      finishImageRemoval?.();
      cancelImageResize?.();
      enteringImageIds.clear();
      imageZoneGeneration += 1;
      clearTimeout(imageZoneTimer);
      imageZoneTimer = null;

      lastImageZoneSignature = "";

      const editor = getEditor();
      if (!editor || imageZoneIds.length === 0) {
        imageZoneIds = [];
        return;
      }

      const ids = imageZoneIds;
      imageZoneIds = [];
      try {
        editor.changeViewZones((accessor) => {
          for (const zoneId of ids) accessor.removeZone(zoneId);
        });
      } catch (error) {
        // This can fail while the editor is being disposed. It does not affect behavior, so only log it
        reportError(error, { boundary: "editor.images", level: "debug" });
      }
    }

    // When the editor width changes, fit the image widths again
    function handleLayout(contentWidth) {
      if (Math.abs(contentWidth - lastImageContentWidth) > 8) {
        lastImageContentWidth = contentWidth;
        scheduleImageZones(160);
      }
    }

    async function refreshImageZones() {
      clearTimeout(imageZoneTimer);
      imageZoneTimer = null;
      if (finishImageRemoval) return;

      const model = getEditor()?.getModel();
      if (!model) {
        clearImageZones();
        return;
      }

      const generation = ++imageZoneGeneration;
      const references = scanImageReferences(model);
      if (references.length === 0) {
        clearImageZones();
        return;
      }

      const entries = [];
      for (const reference of references) {
        const record = await store.loadImageRecord(reference.id);
        if (generation !== imageZoneGeneration) return;
        entries.push({ reference, record });
      }

      const editor = getEditor();
      if (
        generation !== imageZoneGeneration ||
        editor?.getModel() !== model ||
        finishImageRemoval
      ) {
        return;
      }

      const layout = editor.getLayoutInfo();
      const maxWidth = Math.max(1, layout.contentWidth - IMAGE_ZONE_PADDING);
      const signature = images.zoneSignature(layout.contentWidth, references);

      if (
        signature === lastImageZoneSignature &&
        imageZoneIds.length > 0
      ) {
        return;
      }

      try {
        cancelImageResize?.();
        const activeControl = document.activeElement;
        const activeImage = activeControl?.closest(".note-image[data-image-key]");
        let nextControl;
        editor.changeViewZones((accessor) => {
          for (const zoneId of imageZoneIds) accessor.removeZone(zoneId);
          imageZoneIds = [];

          for (const { reference, record } of entries) {
            const width = Math.min(Math.max(IMAGE_MIN_WIDTH, reference.width), maxWidth);

            if (!record) {
              const domNode = createMissingImageFigure(reference);
              imageZoneIds.push(
                accessor.addZone({
                  afterLineNumber: reference.lineNumber,
                  heightInPx: 96,
                  domNode,
                })
              );
              continue;
            }

            const ratio = record.width > 0 ? record.height / record.width : 0.5;
            const heightForWidth = (value) => Math.ceil(value * ratio) + IMAGE_ZONE_PADDING;
            const zone = {
              afterLineNumber: reference.lineNumber,
              heightInPx: heightForWidth(width),
              suppressMouseDown: true,
            };
            let zoneId;
            zone.domNode = createImageFigure(reference, record, width, (nextWidth) => {
              zone.heightInPx = heightForWidth(nextWidth);
              getEditor().changeViewZones((zones) => zones.layoutZone(zoneId));
            });
            zoneId = accessor.addZone(zone);
            imageZoneIds.push(zoneId);
            enteringImageIds.delete(reference.id);

            if (activeImage?.dataset.imageKey === imageReferenceKey(reference)) {
              nextControl = [...zone.domNode.querySelectorAll("button")].find(
                (button) => button.className === activeControl.className
              );
            }
          }
        });
        if (nextControl) {
          nextControl.parentElement.firstElementChild.focus({ preventScroll: true });
          nextControl.focus({ preventScroll: true });
        }
        lastImageZoneSignature = signature;
      } catch (error) {
        reportError(NT.toAppError(error, "RENDER", "editor.images"), {
          boundary: "editor.images",
        });
      }
    }

    function createImageFigure(reference, record, width, layoutImage) {
      const wrapper = document.createElement("div");
      wrapper.className = "note-image-zone";

      const figure = document.createElement("figure");
      figure.className = "note-image";
      figure.style.width = `${width}px`;
      figure.dataset.imageKey = imageReferenceKey(reference);
      if (enteringImageIds.has(reference.id)) figure.dataset.imageMotion = "enter";

      const setWidth = (value) => {
        width = value;
        figure.style.width = `${value}px`;
        layoutImage(value);
      };

      const deleteButton = document.createElement("button");
      deleteButton.type = "button";
      deleteButton.className = "note-image-delete";
      deleteButton.setAttribute("aria-label", t("image.delete"));
      deleteButton.setAttribute("aria-keyshortcuts", "Delete Backspace");
      deleteButton.title = t("image.delete");
      deleteButton.append(icon("close"));
      deleteButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        animateImageRemoval(reference, figure);
      });

      const preview = document.createElement("button");
      preview.type = "button";
      preview.className = "note-image-preview";
      preview.setAttribute("aria-label", t("image.enlarge"));
      preview.title = t("image.enlargeHint");
      const image = document.createElement("img");
      image.src = getImageObjectUrl(record);
      image.alt = "";
      image.draggable = false;
      image.decoding = "async";
      preview.append(image);
      // One click enlarges (the delete and resize buttons appear on hover)
      preview.addEventListener("click", () => {
        preview.focus({ preventScroll: true });
        openImagePreview(record, figure);
      });

      const handle = document.createElement("button");
      handle.type = "button";
      handle.className = "note-image-resize";
      handle.setAttribute("aria-label", t("image.resize"));
      handle.title = t("image.resizeHint");
      handle.append(icon("image-resize"));

      handle.addEventListener("pointerdown", (event) => {
        startImageResize(event, reference, width, setWidth);
      });

      handle.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();

        if (isReadOnly() || cancelImageResize || finishImageRemoval) return;
        const nextWidth = clampImageWidth(width + (event.key === "ArrowRight" ? 24 : -24));
        if (nextWidth === width) return;

        setWidth(nextWidth);
        updateImageWidth(reference, nextWidth);
      });

      figure.addEventListener("mousedown", (event) => {
        event.stopPropagation();
      });
      figure.addEventListener("keydown", (event) => {
        if (isImeKey(event)) return;
        if (
          (event.key === "Delete" || event.key === "Backspace") &&
          NT.ui.modifiers(event) === ""
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) animateImageRemoval(reference, figure);
          return;
        }
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (cancelImageResize) cancelImageResize();
        else getEditor()?.focus();
      });

      figure.append(preview, deleteButton, handle);
      wrapper.append(figure);
      return wrapper;
    }

    function openImagePreview(record, figure) {
      if (!record?.blob || previewDialog.open) return;
      imagePreviewOpener = {
        model: getEditor()?.getModel(),
        key: figure.dataset.imageKey,
      };
      previewImage.src = getImageObjectUrl(record);
      previewDialog.showModal();
    }

    function closeImagePreview() {
      const dialog = previewDialog;
      if (!dialog.open || dialog.dataset.imageMotion === "exit") return;
      dialog.dataset.imageMotion = "exit";
      cancelImagePreviewExit = afterImageMotion(dialog, "image-preview-exit", () => dialog.close());
    }

    function afterImageMotion(element, name, onFinish) {
      const animation = element.getAnimations().find(({ animationName }) => animationName === name);
      const duration = animation?.effect?.getComputedTiming().endTime || 0;
      let timer;
      let active = true;
      const cancel = () => {
        active = false;
        clearTimeout(timer);
      };
      const finish = () => {
        if (!active) return;
        cancel();
        onFinish();
      };
      if (duration === 0) {
        finish();
      } else {
        timer = setTimeout(finish, duration + 50);
        animation.finished.then(finish, finish);
      }
      return cancel;
    }

    function animateImageRemoval(reference, figure) {
      const editor = getEditor();
      const model = editor?.getModel();
      if (!model || !getMonaco() || isReadOnly() || figure.inert || finishImageRemoval) return;

      cancelImageResize?.();
      if (!removeImageReference(model, reference)) return;

      editor.focus();
      figure.inert = true;
      figure.dataset.imageMotion = "exit";
      let cancelMotion;
      const finish = () => {
        cancelMotion?.();
        finishImageRemoval = null;
        lastImageZoneSignature = "";
        scheduleImageZones(0);
      };
      finishImageRemoval = finish;
      cancelMotion = afterImageMotion(figure, "note-image-exit", finish);
      showSnackbar(t("image.deleted"));
    }

    function findImageReference(model, reference) {
      return images.findImageReference(scanImageReferences(model), reference);
    }

    function removeImageReference(model, reference) {
      if (isReadOnly() || model.isDisposed()) return false;
      const target = findImageReference(model, reference);
      if (!target) return false;

      const monaco = getMonaco();
      const editor = getEditor();
      const { lineNumber } = target;
      const lineCount = model.getLineCount();
      const maxColumn = model.getLineMaxColumn(lineNumber);
      const range =
        lineNumber < lineCount
          ? new monaco.Range(lineNumber, 1, lineNumber + 1, 1)
          : lineNumber > 1
            ? new monaco.Range(
                lineNumber - 1,
                model.getLineMaxColumn(lineNumber - 1),
                lineNumber,
                maxColumn
              )
            : new monaco.Range(1, 1, 1, maxColumn);

      const edits = [{ range, text: "", forceMoveMarkers: true }];
      editor.pushUndoStop();
      const removed = editor.executeEdits("remove-image", edits);
      editor.pushUndoStop();
      return removed;
    }

    function createMissingImageFigure(reference) {
      const wrapper = document.createElement("div");
      wrapper.className = "note-image-zone";

      const figure = document.createElement("figure");
      figure.className = "note-image note-image-missing";
      figure.style.width = "360px";
      figure.textContent = t("image.missing", { id: reference.id });
      wrapper.append(figure);
      return wrapper;
    }

    function clampImageWidth(width) {
      return images.clampImageWidth(width, getEditor().getLayoutInfo().contentWidth);
    }

    function startImageResize(event, reference, initialWidth, setWidth) {
      const model = getEditor()?.getModel();
      if (
        !model || isReadOnly() || event.button !== 0 ||
        cancelImageResize || finishImageRemoval
      ) {
        return;
      }

      const handle = event.currentTarget;
      const { pointerId, clientX: startX } = event;
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(pointerId);
      event.preventDefault();
      event.stopPropagation();

      let width = initialWidth;
      let frame = 0;

      const handleMove = (moveEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        width = clampImageWidth(initialWidth + moveEvent.clientX - startX);
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          setWidth(width);
        });
      };

      const finish = (commit) => {
        handle.removeEventListener("pointermove", handleMove);
        handle.removeEventListener("pointerup", handleUp);
        handle.removeEventListener("pointercancel", handleCancel);
        handle.removeEventListener("lostpointercapture", handleCancel);
        cancelAnimationFrame(frame);
        cancelImageResize = null;
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
        document.body.classList.remove("image-resizing");

        if (getEditor()?.getModel() !== model) return;
        const finalWidth = commit ? width : initialWidth;
        setWidth(finalWidth);
        if (finalWidth !== initialWidth) updateImageWidth(reference, finalWidth);
      };
      const handleUp = (upEvent) => {
        if (upEvent.pointerId !== pointerId) return;
        width = clampImageWidth(initialWidth + upEvent.clientX - startX);
        finish(!isReadOnly());
      };
      const handleCancel = (cancelEvent) => {
        if (cancelEvent.pointerId === pointerId) finish(false);
      };
      cancelImageResize = () => finish(false);

      document.body.classList.add("image-resizing");
      handle.addEventListener("pointermove", handleMove);
      handle.addEventListener("pointerup", handleUp);
      handle.addEventListener("pointercancel", handleCancel);
      handle.addEventListener("lostpointercapture", handleCancel);
    }

    function updateImageWidth(reference, width) {
      const editor = getEditor();
      const monaco = getMonaco();
      const model = editor?.getModel();
      if (!model || !monaco || isReadOnly()) return;

      const { id: imageId } = reference;
      const target = findImageReference(model, reference);
      if (!target) return;

      const { lineNumber } = target;
      const edit = images.imageWidthEdit(model.getLineContent(lineNumber), imageId, width);
      if (!edit) return;

      editor.pushUndoStop();
      editor.executeEdits("resize-image", [
        {
          range: new monaco.Range(
            lineNumber,
            edit.startColumn,
            lineNumber,
            edit.endColumn
          ),
          text: edit.text,
          forceMoveMarkers: true,
        },
      ]);
      editor.pushUndoStop();
      scheduleImageZones(60);
    }

    function bindEvents() {
      host.addEventListener("paste", paste.handleImagePaste, true);

      previewDialog.addEventListener("click", (event) => {
        if (event.target === previewDialog) {
          closeImagePreview();
        }
      });
      previewClose.addEventListener("click", closeImagePreview);
      previewDialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        closeImagePreview();
      });

      previewDialog.addEventListener("close", () => {
        cancelImagePreviewExit?.();
        cancelImagePreviewExit = null;
        delete previewDialog.dataset.imageMotion;
        previewImage.removeAttribute("src");
        const opener = imagePreviewOpener;
        imagePreviewOpener = null;
        const editor = getEditor();
        if (!opener || isReadOnly() || !editor || editor.getModel() !== opener.model) return;
        const preview = host.querySelector(
          `[data-image-key="${CSS.escape(opener.key)}"] .note-image-preview`
        );
        if (preview) preview.focus({ preventScroll: true });
        else editor.focus();
      });
    }

    return {
      schedule: scheduleImageZones,
      clear: clearImageZones,
      handleLayout,
      cancelResize: () => cancelImageResize?.(),
      finishRemoval: () => finishImageRemoval?.(),
      bindEvents,
      revokeObjectUrls,
      syncPendingImages: () => store.syncPendingImages(),
    };
  }

  NT.imageZones = { create };
})(globalThis);
