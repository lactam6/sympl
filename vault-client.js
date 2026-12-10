/* Chrome Native Messaging client for the Sympl vault.
 * Every public async function returns a Result ({ ok:true, value } / { ok:false, error }) and never throws.
 * error is an AppError (HOST_UNAVAILABLE / HOST_TIMEOUT / PROTOCOL). The original code returned by the host
 * (NOT_FOUND / CONFLICT, etc.) is kept in error.hostCode.
 *   init() -> ok({ root, info })   load / save / importState / getTab / getImage /
 *   saveImage / listImages / getLocation / setLocation -> ok(host data)
 *   reconnect() -> ok({ root })
 * onChange / onStatus / isSuperseded / isAvailable / getRoot / disconnect are synchronous and not Results. */
"use strict";

(() => {
  const { t } = globalThis.NT?.i18n ?? require("./lib/i18n.js");
  const E =
    globalThis.NT?.AppError
      ? globalThis.NT
      : typeof require === "function"
        ? require("./lib/errors.js")
        : null;
  if (!E) throw new Error(t("error.loadOrder", { file: "lib/errors.js" }));

  const { AppError, ErrorCode, toAppError, reportError } = E;

  const HOST_NAME = "io.github.lactam6.sympl";
  const DEFAULT_TIMEOUT = 15000;
  const HELLO_TIMEOUT = 5000;
  const BOUNDARY = "vault";
  const watchedPorts = new WeakSet();

  let port = null;
  let root = "";
  let available = false;
  let nextId = 1;
  let helloPromise = null;
  const pending = new Map();
  const chunkBuffers = new Map();
  const changeHandlers = new Set();
  const statusHandlers = new Set();

  function hostError(code, message, cause) {
    return new AppError(code, message, {
      cause,
      boundary: BOUNDARY,
      retryable: code === ErrorCode.HOST_UNAVAILABLE || code === ErrorCode.HOST_TIMEOUT,
    });
  }

  // Subscribers are called only here. If one throws, the others are still called
  // and the exception goes to reportError.
  function safeEmit(handlers, payload, boundary) {
    for (const handler of [...handlers]) {
      try {
        handler(payload);
      } catch (error) {
        reportError(error, { boundary, level: "warn" });
      }
    }
  }

  const emitStatus = () =>
    safeEmit(statusHandlers, { available, root }, `${BOUNDARY}.status`);

  function settle(id, outcome) {
    const resolver = pending.get(id);
    chunkBuffers.delete(id);
    if (!resolver) return false;
    pending.delete(id);
    clearTimeout(resolver.timer);
    if (outcome.error) resolver.reject(outcome.error);
    else resolver.resolve(outcome.value);
    return true;
  }

  // superseded: requests aborted because the user's reconnect dropped the port.
  // Not a failure; the caller can retry after reconnecting (detect with isSuperseded)
  function rejectAll(message, { superseded = false } = {}) {
    for (const id of [...pending.keys()]) {
      const error = hostError(ErrorCode.HOST_UNAVAILABLE, message);
      error.superseded = superseded;
      settle(id, { error });
    }
    chunkBuffers.clear();
  }

  function connect() {
    if (port) return port;

    let next;
    try {
      next = chrome.runtime.connectNative(HOST_NAME);
    } catch (error) {
      available = false;
      emitStatus();
      throw hostError(
        ErrorCode.HOST_UNAVAILABLE,
        error?.message || t("vault.cannotConnect"),
        error
      );
    }

    port = next;
    next.onMessage.addListener(handleMessage);
    next.onDisconnect.addListener(() => {
      // Ignore notifications from an old port dropped by a reconnect
      if (port !== next) return;
      const lastError = chrome.runtime.lastError;
      const message =
        lastError?.message ||
        t("vault.hostExited");
      port = null;
      available = false;
      helloPromise = null;
      rejectAll(message);
      emitStatus();
    });

    // Right after connecting, send only hello. Vault access (starting the watch) is
    // done after hello so that hello does not time out waiting for the first
    // Documents access.
    return next;
  }

  function ensureWatch(active = port) {
    if (!active || watchedPorts.has(active)) return;
    watchedPorts.add(active);
    try {
      active.postMessage({ id: nextId++, op: "watch" });
    } catch (error) {
      // Try again on the next save or load
      watchedPorts.delete(active);
      reportError(hostError(ErrorCode.HOST_UNAVAILABLE, t("vault.cannotWatch"), error), {
        boundary: `${BOUNDARY}.watch`,
        // For diagnostics. Saving and loading still work, so the user is not notified
        level: "debug",
      });
    }
  }

  function decodeBase64(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function protocolFailure(id, message, cause) {
    const error = hostError(ErrorCode.PROTOCOL, message, cause);
    // If no request is waiting (e.g. a change notification), only record the report
    if (!settle(id, { error })) {
      reportError(error, { boundary: BOUNDARY, level: "warn" });
    }
  }

  function dispatch(message) {
    if (message.event) {
      safeEmit(changeHandlers, message, `${BOUNDARY}.change`);
      return;
    }
    // An error reply with no waiting request (a response to one already settled by a reconnect, etc.)
    // is only recorded. It is not shown on screen.
    if (!settle(message.id, { value: message }) && message.ok === false) {
      reportError(hostError(ErrorCode.PROTOCOL, t("vault.unmatchedReply"), message.error), {
        boundary: BOUNDARY,
        level: "warn",
      });
    }
  }

  function completeChunked(id) {
    const entry = chunkBuffers.get(id);
    if (!entry || entry.parts.length < entry.total) return;

    let length = 0;
    const parts = [];
    for (let i = 0; i < entry.total; i += 1) {
      const part = entry.parts[i];
      if (!part) return; // a fragment has not arrived yet
      parts.push(part);
      length += part.length;
    }
    chunkBuffers.delete(id);

    const merged = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.length;
    }

    let message;
    try {
      message = JSON.parse(new TextDecoder().decode(merged));
    } catch (error) {
      protocolFailure(id, error?.message || t("vault.cannotParse"), error);
      return;
    }
    if (!message || typeof message !== "object") {
      protocolFailure(id, t("vault.badReply"));
      return;
    }
    dispatch(message);
  }

  function handleMessage(message) {
    if (!message || typeof message !== "object") return;

    if (message.chunk === true) {
      const id = message.id;
      if (id === null || id === undefined) return;
      let entry = chunkBuffers.get(id);
      if (!entry) {
        entry = { total: message.total, parts: [] };
        chunkBuffers.set(id, entry);
      }
      try {
        entry.parts[message.index] = decodeBase64(message.b64);
      } catch (error) {
        protocolFailure(id, t("vault.cannotJoin"), error);
        return;
      }
      completeChunked(id);
      return;
    }

    dispatch(message);
  }

  function request(op, payload = {}, timeout = DEFAULT_TIMEOUT) {
    return new Promise((resolve, reject) => {
      let active;
      try {
        active = connect();
      } catch (error) {
        reject(toAppError(error, ErrorCode.HOST_UNAVAILABLE, BOUNDARY));
        return;
      }

      const id = nextId++;
      const timer = setTimeout(() => {
        settle(id, {
          error: hostError(ErrorCode.HOST_TIMEOUT, t("vault.timeout", { op })),
        });
      }, timeout);

      pending.set(id, { resolve, reject, timer });

      try {
        active.postMessage({ id, op, ...payload });
      } catch (error) {
        settle(id, {
          error: hostError(
            ErrorCode.HOST_UNAVAILABLE,
            error?.message || t("vault.cannotSend"),
            error
          ),
        });
      }
    });
  }

  // Turn the host's { ok:false, error } reply into an AppError
  function responseError(result, fallbackMessage) {
    if (result && result.ok === false && result.error) {
      return toAppError(result, ErrorCode.PROTOCOL, BOUNDARY);
    }
    return hostError(ErrorCode.PROTOCOL, fallbackMessage, result);
  }

  function failure(error) {
    return E.err(toAppError(error, ErrorCode.HOST_UNAVAILABLE, BOUNDARY));
  }

  async function init() {
    if (available) return E.ok({ root });
    if (helloPromise) return helloPromise;

    helloPromise = (async () => {
      let result;
      try {
        result = await request("hello", {}, HELLO_TIMEOUT);
      } catch (error) {
        result = { ok: false, error: toAppError(error, ErrorCode.HOST_UNAVAILABLE, BOUNDARY) };
      }
      if (result?.ok) {
        available = true;
        root = result.data?.root || "";
        ensureWatch();
        emitStatus();
        return E.ok({ root, info: result.data });
      }
      available = false;
      emitStatus();
      const error =
        result?.error instanceof AppError
          ? result.error
          : responseError(result, t("vault.cannotConnect"));
      return E.err(error);
    })().finally(() => {
      helloPromise = null;
    });

    return helloPromise;
  }

  // True when the host replied with an application error (not "host unavailable" / timeout)
  function hostAnswered(result) {
    const code = String(result?.error?.code || "");
    return result?.ok === false && Boolean(result.error) && code !== "HOST_UNAVAILABLE" && code !== "TIMEOUT" && code !== "HOST_TIMEOUT";
  }

  function markUnavailable() {
    available = false;
    emitStatus();
  }

  async function load() {
    try {
      const result = await request("load", {}, 20000);
      if (!result?.ok) {
        // An error reply means the host answered, so it is still reachable
        if (!hostAnswered(result)) markUnavailable();
        return E.err(responseError(result, t("vault.cannotLoad")));
      }
      available = true;
      root = result.data?.root || root;
      ensureWatch();
      return E.ok(result.data);
    } catch (error) {
      return failure(error);
    }
  }

  // extra (optional): { baseStructure, altHashes }, see the host's save
  async function save(state, baseHashes, baseDocIds, extra = {}) {
    try {
      const message = { state, baseHashes, baseDocIds };
      if (extra?.baseStructure) message.baseStructure = extra.baseStructure;
      if (extra?.altHashes && Object.keys(extra.altHashes).length > 0) {
        message.altHashes = extra.altHashes;
      }
      const result = await request(
        "save",
        message,
        30000
      );
      if (!result?.ok) {
        // An error reply (TOO_LARGE, INVALID_ARGUMENT, ...) means the host answered:
        // keep it available so the editor can tell the real reason. Transport
        // failures throw above and are handled by failure()
        if (!hostAnswered(result)) markUnavailable();
        return E.err(responseError(result, t("vault.cannotSave")));
      }
      available = true;
      ensureWatch();
      return E.ok(result.data);
    } catch (error) {
      return failure(error);
    }
  }

  async function importState(state) {
    try {
      const result = await request("import", { state }, 30000);
      if (!result?.ok) {
        return E.err(responseError(result, t("vault.cannotImport")));
      }
      available = true;
      return E.ok(result.data);
    } catch (error) {
      return failure(error);
    }
  }

  async function getTab(tabId, options = {}) {
    try {
      const result = await request(
        "getTab",
        { tabId, offset: options.offset, limit: options.limit },
        15000
      );
      if (!result?.ok) {
        return E.err(responseError(result, t("vault.cannotReadTab")));
      }
      return E.ok(result.data);
    } catch (error) {
      return failure(error);
    }
  }

  async function getImage(id) {
    try {
      const result = await request("getImage", { imageId: id }, 30000);
      if (!result?.ok) {
        return E.err(responseError(result, t("vault.cannotReadImage")));
      }
      return E.ok(result.data);
    } catch (error) {
      return failure(error);
    }
  }

  async function saveImage(image) {
    try {
      const result = await request(
        "saveImage",
        {
          imageId: image.id,
          data: image.data,
          mimeType: image.mimeType,
          width: image.width,
          height: image.height,
        },
        30000
      );
      if (!result?.ok) {
        return E.err(responseError(result, t("vault.cannotSaveImage")));
      }
      return E.ok(result.data);
    } catch (error) {
      return failure(error);
    }
  }

  async function listImages() {
    try {
      const result = await request("listImages", {}, 15000);
      if (!result?.ok) {
        return E.err(responseError(result, t("vault.cannotListImages")));
      }
      return E.ok(result.data);
    } catch (error) {
      return failure(error);
    }
  }

  // For the settings screen. Returns the save-location kind (icloud / documents / custom) and root.
  async function getLocation() {
    try {
      const result = await request("getLocation", {}, 10000);
      if (!result?.ok) {
        return E.err(responseError(result, t("vault.cannotReadLocation")));
      }
      available = true;
      root = result.data?.root || root;
      emitStatus();
      return E.ok(result.data);
    } catch (error) {
      return failure(error);
    }
  }

  // base: icloud | documents | custom. For custom, path is used.
  // Switch to a location that already has notes only when confirm: true is passed.
  async function setLocation(location) {
    try {
      const result = await request("setLocation", location, 30000);
      if (!result?.ok) {
        return E.err(responseError(result, t("vault.cannotChangeLocation")));
      }
      available = true;
      root = result.data?.root || root;
      ensureWatch();
      emitStatus();
      return E.ok(result.data);
    } catch (error) {
      return failure(error);
    }
  }

  function onChange(handler) {
    if (typeof handler !== "function") return () => false;
    changeHandlers.add(handler);
    return () => changeHandlers.delete(handler);
  }

  function onStatus(handler) {
    if (typeof handler !== "function") return () => false;
    statusHandlers.add(handler);
    safeEmit([handler], { available, root }, `${BOUNDARY}.status`);
    return () => statusHandlers.delete(handler);
  }

  // Close the port. Waiting requests are rejected with HOST_UNAVAILABLE.
  function dropPort(reason, { superseded = false } = {}) {
    const current = port;
    port = null;
    helloPromise = null;
    available = false;
    rejectAll(reason, { superseded });
    if (!current) return;
    try {
      current.disconnect();
    } catch (error) {
      // Disconnecting an already closed port throws. The connection is already dropped
      reportError(hostError(ErrorCode.HOST_UNAVAILABLE, t("vault.portClosed"), error), {
        boundary: `${BOUNDARY}.disconnect`,
        // For diagnostics. The connection is already dropped, so the user is not notified
        level: "debug",
      });
    }
  }

  function disconnect() {
    if (!port && pending.size === 0) return;
    dropPort(t("vault.closed"));
    emitStatus();
  }

  // Drop the port and start over from hello (the user's "reconnect" action)
  async function reconnect() {
    dropPort(t("vault.superseded"), { superseded: true });
    const result = await init();
    return result.ok ? E.ok({ root: result.value.root }) : result;
  }

  const api = {
    HOST_NAME,
    init,
    load,
    save,
    importState,
    getTab,
    getImage,
    saveImage,
    listImages,
    getLocation,
    setLocation,
    onChange,
    onStatus,
    disconnect,
    reconnect,
    isSuperseded: (error) => error instanceof AppError && error.superseded === true,
    isAvailable: () => available,
    getRoot: () => root,
  };

  globalThis.YamlNotesVault = api;
  if (typeof module === "object") module.exports = api;
})();
