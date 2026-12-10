/*
 * Pasted images: where they are kept and the pure decisions about the
 * "# yaml-image://<id>?w=<width>" lines that refer to them.
 *
 * - create({ vaultClient, now }) makes the store the editor uses: records are
 *   kept in IndexedDB (yamlNotesImages / images) and, when the folder is
 *   connected, in the folder through sympl-host (vaultClient.getImage /
 *   saveImage). Loading looks in the memory cache, then IndexedDB, then the
 *   folder. Folder or IndexedDB failures are reported (boundary
 *   "editor.images", level warn) and read as "no image".
 * - IndexedDB put/read return a Result (like lib/storage.js) with AppError
 *   STORAGE_WRITE / STORAGE_READ.
 * - Pure helpers: image ids, scanning lines for image references, widths,
 *   the view-zone signature, the edit that changes a reference's width,
 *   base64 <-> Blob.
 *
 * Classic script, after lib/errors.js. Exposes NT.imageStore (also
 * module.exports for Node tests).
 */
(function (root) {
  "use strict";
  const { t } = root.NT?.i18n ?? require("./i18n.js");

  const E =
    root.NT?.AppError
      ? root.NT
      : typeof require === "function"
        ? require("./errors.js")
        : null;
  if (!E) throw new Error(t("error.loadOrder", { file: "lib/errors.js" }));

  const { ErrorCode, toAppError, ok, err } = E;

  const IMAGE_DB_NAME = "yamlNotesImages";
  const IMAGE_STORE_NAME = "images";
  const IMAGE_MAX_DIMENSION = 2000;
  const IMAGE_DEFAULT_WIDTH = 640;
  const IMAGE_MIN_WIDTH = 120;
  const IMAGE_ZONE_PADDING = 16;
  const BOUNDARY = "editor.images";

  /* ---------- Pure helpers ---------- */

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function createImageId(crypto = root.crypto) {
    const random = crypto?.randomUUID?.()
      ?.replace(/-/g, "")
      .slice(0, 12);
    return `img-${random ?? Math.random().toString(36).slice(2, 14)}`;
  }

  // lines: the text of each model line (line 1 is lines[0])
  function scanImageReferences(lines) {
    const pattern =
      /^\s*#\s*yaml-image:\/\/([A-Za-z0-9_-]+)(?:\?w=(\d+))?/;
    const references = [];

    for (let index = 0; index < lines.length; index++) {
      const match = lines[index].match(pattern);
      if (!match) continue;

      const width = Number(match[2]);
      references.push({
        lineNumber: index + 1,
        id: match[1],
        width:
          Number.isFinite(width) && width > 0 ? width : IMAGE_DEFAULT_WIDTH,
      });
    }

    return references;
  }

  function findImageReference(references, reference) {
    const matches = references.filter(({ id }) => id === reference.id);
    return matches.find(({ lineNumber }) => lineNumber === reference.lineNumber) ?? matches[0];
  }

  function imageReferenceKey(reference) {
    return `${reference.lineNumber}:${reference.id}`;
  }

  function zoneSignature(contentWidth, references) {
    return `${contentWidth}|${references
      .map((reference) => `${reference.lineNumber}:${reference.id}:${reference.width}`)
      .join("|")}`;
  }

  function clampImageWidth(width, contentWidth) {
    return Math.round(
      Math.min(Math.max(1, contentWidth - IMAGE_ZONE_PADDING), Math.max(IMAGE_MIN_WIDTH, width))
    );
  }

  // Size of a pasted image. Shrink the long side to at most IMAGE_MAX_DIMENSION
  function fitImageSize(sourceWidth, sourceHeight, type) {
    const scale = Math.min(
      1,
      IMAGE_MAX_DIMENSION / Math.max(sourceWidth, sourceHeight)
    );
    const width = Math.max(1, Math.round(sourceWidth * scale));
    const height = Math.max(1, Math.round(sourceHeight * scale));

    const needsConversion =
      scale < 1 ||
      !["image/png", "image/jpeg", "image/webp"].includes(type);

    return { width, height, needsConversion };
  }

  function displayWidth(width) {
    return Math.min(Math.max(width || IMAGE_DEFAULT_WIDTH, 120), 640);
  }

  // Edit that rewrites the width in a reference line. null if the reference is not found
  function imageWidthEdit(lineText, imageId, width) {
    const safeWidth = Math.max(IMAGE_MIN_WIDTH, Math.round(width));
    const pattern = new RegExp(
      `yaml-image:\\/\\/${escapeRegExp(imageId)}(?:\\?w=\\d+)?`
    );

    const match = lineText.match(pattern);
    if (!match) return null;

    const start = match.index;
    return {
      startColumn: start + 1,
      endColumn: start + match[0].length + 1,
      text: `yaml-image://${imageId}?w=${safeWidth}`,
    };
  }

  function base64ToBlob(base64, type) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes], { type: type || "image/png" });
  }

  async function blobToBase64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const chunkSize = 0x8000;
    for (let index = 0; index < bytes.length; index += chunkSize) {
      binary += String.fromCharCode(
        ...bytes.subarray(index, index + chunkSize)
      );
    }
    return btoa(binary);
  }

  /* ---------- Store ---------- */

  function create({
    vaultClient,
    now = Date.now,
    getIndexedDB = () => root.indexedDB,
    report = E.reportError,
  } = {}) {
    const imageRecordCache = new Map();
    let imageDbPromise = null;

    function openImageDb() {
      if (imageDbPromise) return imageDbPromise;

      imageDbPromise = new Promise((resolve, reject) => {
        const indexedDB = getIndexedDB();
        if (!indexedDB) {
          reject(new Error("IndexedDB is not available"));
          return;
        }

        const request = indexedDB.open(IMAGE_DB_NAME, 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(IMAGE_STORE_NAME)) {
            db.createObjectStore(IMAGE_STORE_NAME, { keyPath: "id" });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }).catch((error) => {
        imageDbPromise = null;
        throw error;
      });

      return imageDbPromise;
    }

    async function putImageRecord(record) {
      try {
        const db = await openImageDb();
        await new Promise((resolve, reject) => {
          const transaction = db.transaction(IMAGE_STORE_NAME, "readwrite");
          transaction.objectStore(IMAGE_STORE_NAME).put(record);
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error);
        });
        return ok(undefined);
      } catch (error) {
        return err(toAppError(error, ErrorCode.STORAGE_WRITE, BOUNDARY));
      }
    }

    async function readImageRecord(id) {
      try {
        const db = await openImageDb();
        const record = await new Promise((resolve, reject) => {
          const transaction = db.transaction(IMAGE_STORE_NAME, "readonly");
          const request = transaction.objectStore(IMAGE_STORE_NAME).get(id);
          request.onsuccess = () => resolve(request.result ?? null);
          request.onerror = () => reject(request.error);
          // An abort for a reason other than failure (e.g. closing the DB) fires no onerror
          transaction.onabort = () =>
            reject(transaction.error ?? new Error(t("error.imageReadAborted")));
        });
        return ok(record);
      } catch (error) {
        return err(toAppError(error, ErrorCode.STORAGE_READ, BOUNDARY));
      }
    }

    // Ids of every image stored in the browser (IndexedDB)
    async function readAllImageIds() {
      try {
        const db = await openImageDb();
        const ids = await new Promise((resolve, reject) => {
          const transaction = db.transaction(IMAGE_STORE_NAME, "readonly");
          const request = transaction.objectStore(IMAGE_STORE_NAME).getAllKeys();
          request.onsuccess = () => resolve(request.result || []);
          request.onerror = () => reject(request.error);
          transaction.onabort = () =>
            reject(transaction.error ?? new Error(t("error.imageReadAborted")));
        });
        return ok(ids);
      } catch (error) {
        return err(toAppError(error, ErrorCode.STORAGE_READ, BOUNDARY));
      }
    }

    async function loadVaultImageRecord(id) {
      if (!vaultClient?.isAvailable?.()) return null;

      try {
        const imageResult = await vaultClient.getImage(id);
        if (!imageResult.ok) {
          // A missing image in the folder is not an error. Treat it as "no image" and do not report
          if (imageResult.error.hostCode === "NOT_FOUND") return null;
          throw imageResult.error;
        }
        const image = imageResult.value;
        if (!image?.data) return null;
        const record = {
          id,
          blob: base64ToBlob(image.data, image.type),
          width: image.width || IMAGE_DEFAULT_WIDTH,
          height: image.height || 480,
          type: image.type || "image/png",
          createdAt: image.createdAt || now(),
        };
        imageRecordCache.set(id, record);
        return record;
      } catch (error) {
        report(toAppError(error, ErrorCode.STORAGE_READ, BOUNDARY), {
          level: "warn",
        });
        return null;
      }
    }

    async function loadImageRecord(id) {
      if (imageRecordCache.has(id)) return imageRecordCache.get(id);

      const local = await readImageRecord(id);
      if (!local.ok) {
        // If not local, try the Vault. Unreadable images count as "no image"
        report(local.error, { level: "warn" });
      } else if (local.value) {
        imageRecordCache.set(id, local.value);
        return local.value;
      }

      return loadVaultImageRecord(id);
    }

    async function saveImageToVault(record) {
      if (!vaultClient?.isAvailable?.()) return;
      try {
        const data = await blobToBase64(record.blob);
        const saved = await vaultClient.saveImage({
          id: record.id,
          data,
          mimeType: record.type,
          width: record.width,
          height: record.height,
        });
        if (!saved.ok) throw saved.error;
      } catch (error) {
        report(toAppError(error, ErrorCode.STORAGE_WRITE, BOUNDARY), {
          level: "warn",
        });
      }
    }

    // Save a pasted image. Throws an AppError if it cannot be saved in the browser
    // (folder save failures are only reported)
    async function addImage({ blob, width, height, type }) {
      const id = createImageId();
      const record = {
        id,
        blob,
        width,
        height,
        type,
        createdAt: now(),
      };

      const put = await putImageRecord(record);
      if (!put.ok) throw put.error;
      imageRecordCache.set(id, record);
      await saveImageToVault(record);

      return {
        id,
        width,
        height,
        displayWidth: displayWidth(width),
      };
    }

    // Upload images that exist only in the browser (pasted while the folder was
    // unreachable, or before sympl-host was installed). Never throws
    async function syncPendingImages() {
      try {
        if (!vaultClient?.isAvailable?.()) return;
        const listed = await vaultClient.listImages();
        if (!listed.ok) throw listed.error;
        const inFolder = new Set(
          (listed.value?.images || []).map((image) => (typeof image === "string" ? image : image?.id))
        );
        const local = await readAllImageIds();
        if (!local.ok) throw local.error;
        for (const id of local.value) {
          if (inFolder.has(id)) continue;
          const record = await readImageRecord(id);
          if (!record.ok) {
            report(record.error, { level: "warn" });
            continue;
          }
          if (record.value) await saveImageToVault(record.value);
        }
      } catch (error) {
        report(toAppError(error, ErrorCode.STORAGE_WRITE, BOUNDARY), { level: "warn" });
      }
    }

    return { loadImageRecord, addImage, syncPendingImages, putImageRecord, readImageRecord };
  }

  const api = {
    IMAGE_DEFAULT_WIDTH,
    IMAGE_MIN_WIDTH,
    IMAGE_ZONE_PADDING,
    IMAGE_MAX_DIMENSION,
    createImageId,
    scanImageReferences,
    findImageReference,
    imageReferenceKey,
    zoneSignature,
    clampImageWidth,
    fitImageSize,
    displayWidth,
    imageWidthEdit,
    base64ToBlob,
    blobToBase64,
    create,
  };
  const NT = (root.NT = root.NT || {});
  NT.imageStore = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(globalThis);
