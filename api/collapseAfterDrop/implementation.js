"use strict";

var { ExtensionCommon } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
);
var { ExtensionSupport } = ChromeUtils.importESModule(
  "resource:///modules/ExtensionSupport.sys.mjs"
);
var { MailServices } = ChromeUtils.importESModule(
  "resource:///modules/MailServices.sys.mjs"
);

const LOG_FILENAME = "collapse-after-drop.log";
const LOG_PREFIX = "[Collapse After Drop]";

function errorDetails(error) {
  return {
    message: String(error),
    name: error?.name,
    stack: error?.stack,
  };
}

function rowDetails(row) {
  if (!row) {
    return null;
  }
  return {
    classes: row.className,
    collapsed: row.classList?.contains("collapsed"),
    connected: row.isConnected,
    hasChildren: row.classList?.contains("children"),
    modeName: row.modeName,
    name: row.name,
    uri: row.uri,
  };
}

function folderDetails(folder) {
  if (!folder) {
    return null;
  }
  const details = {};
  for (const [key, getValue] of Object.entries({
    URI: () => folder.URI,
    canCreateSubfolders: () => folder.canCreateSubfolders,
    canRename: () => folder.canRename,
    flags: () => folder.flags,
    isServer: () => folder.isServer,
    name: () => folder.name,
    parentURI: () => folder.parent?.URI,
    prettyName: () => folder.prettyName,
    serverHostName: () => folder.server?.hostName,
    serverType: () => folder.server?.type,
  })) {
    try {
      details[key] = getValue();
    } catch (error) {
      details[`${key}Error`] = String(error);
    }
  }
  return details;
}

function paneDetails(about3Pane) {
  let selectedRows = [];
  try {
    selectedRows = [...about3Pane.folderTree.selection.values()].map(
      rowDetails
    );
  } catch (error) {
    selectedRows = [{ error: String(error) }];
  }
  return {
    autoExpandedRows: (about3Pane.folderPane?._autoExpandedRows ?? []).map(
      rowDetails
    ),
    documentReadyState: about3Pane.document?.readyState,
    location: about3Pane.location?.href,
    selectedRows,
  };
}

function dataTransferDetails(dataTransfer, includeFolders = false) {
  if (!dataTransfer) {
    return null;
  }
  const details = {};
  for (const key of ["dropEffect", "effectAllowed", "mozItemCount"]) {
    try {
      details[key] = dataTransfer[key];
    } catch (error) {
      details[`${key}Error`] = String(error);
    }
  }
  details.items = [];
  const itemCount = Number.isInteger(details.mozItemCount)
    ? details.mozItemCount
    : 0;
  for (let i = 0; i < itemCount; i++) {
    const item = { index: i };
    try {
      item.types = Array.from(dataTransfer.mozTypesAt(i));
    } catch (error) {
      item.typesError = String(error);
    }
    if (includeFolders && item.types?.includes("text/x-moz-folder")) {
      try {
        item.folder = folderDetails(
          dataTransfer.mozGetDataAt("text/x-moz-folder", i)
        );
      } catch (error) {
        item.folderError = errorDetails(error);
      }
    }
    details.items.push(item);
  }
  return details;
}

function createDiagnostics() {
  let sequence = 0;
  let dropSequence = 0;
  let transferSequence = 0;
  let writeQueue = Promise.resolve();
  const logPath =
    typeof PathUtils == "undefined"
      ? null
      : PathUtils.join(PathUtils.profileDir, LOG_FILENAME);

  const log = (type, details = {}) => {
    const record = {
      timestamp: new Date().toISOString(),
      sequence: ++sequence,
      type,
      ...details,
    };
    let serialized;
    try {
      serialized = JSON.stringify(record);
    } catch (error) {
      serialized = JSON.stringify({
        timestamp: record.timestamp,
        sequence: record.sequence,
        type: "diagnostic-serialization-error",
        originalType: type,
        error: errorDetails(error),
      });
    }

    if (typeof console != "undefined") {
      console.info(`${LOG_PREFIX} ${serialized}`);
    }
    if (logPath && typeof IOUtils != "undefined") {
      writeQueue = writeQueue
        .then(() =>
          IOUtils.writeUTF8(logPath, `${serialized}\n`, {
            mode: "appendOrCreate",
          })
        )
        .catch(error => {
          if (typeof console != "undefined") {
            console.error(
              `${LOG_PREFIX} Could not write ${logPath}`,
              error
            );
          }
        });
    }
    return record;
  };

  return {
    log,
    logPath,
    nextDropId: () => `drop-${++dropSequence}`,
    nextTransferId: () => `transfer-${++transferSequence}`,
  };
}

function restoreRows(folderTree, rows, diagnostics = null, context = {}) {
  diagnostics?.log("restore-start", {
    ...context,
    rows: rows.map(rowDetails),
  });
  for (const row of rows) {
    const before = rowDetails(row);
    try {
      folderTree.collapseRow(row);
      diagnostics?.log("restore-row", {
        ...context,
        before,
        after: rowDetails(row),
      });
    } catch (error) {
      diagnostics?.log("restore-row-error", {
        ...context,
        before,
        error: errorDetails(error),
      });
    }
  }
  diagnostics?.log("restore-finish", {
    ...context,
    rows: rows.map(rowDetails),
  });
}

function scheduleRestore(
  about3Pane,
  rows,
  diagnostics = null,
  context = {}
) {
  const scheduledRows = [...rows];
  diagnostics?.log("restore-scheduled", {
    ...context,
    rows: scheduledRows.map(rowDetails),
  });
  about3Pane.setTimeout(
    () =>
      restoreRows(
        about3Pane.folderTree,
        scheduledRows,
        diagnostics,
        context
      ),
    0
  );
}

function handleDrop(
  about3Pane,
  event,
  pendingTransfers,
  diagnostics = null
) {
  const dropId = diagnostics?.nextDropId();
  diagnostics?.log("drop-capture", {
    dropId,
    pane: paneDetails(about3Pane),
    target: rowDetails(event.target?.closest?.("li")),
    transfer: dataTransferDetails(event.dataTransfer, true),
  });
  if (event.dataTransfer.dropEffect == "none") {
    diagnostics?.log("drop-ignored", {
      dropId,
      reason: "drop-effect-none",
    });
    return;
  }
  const destinationRow = event.target.closest("li");
  if (!destinationRow) {
    diagnostics?.log("drop-ignored", {
      dropId,
      reason: "no-destination-row",
    });
    return;
  }
  const types = Array.from(event.dataTransfer.mozTypesAt(0));
  const rows = [...about3Pane.folderPane._autoExpandedRows];
  if (types.includes("text/x-moz-message")) {
    if (rows.length) {
      scheduleRestore(about3Pane, rows, diagnostics, {
        dropId,
        reason: "message-drop",
      });
    } else {
      diagnostics?.log("drop-no-restore-needed", {
        dropId,
        reason: "message-drop-with-no-auto-expanded-rows",
      });
    }
    return;
  }
  if (!types.includes("text/x-moz-folder")) {
    diagnostics?.log("drop-ignored", {
      dropId,
      reason: "unsupported-transfer-type",
      types,
    });
    return;
  }

  if (destinationRow.classList.contains("collapsed")) {
    rows.push(destinationRow);
  }
  if (!rows.length) {
    diagnostics?.log("drop-no-restore-needed", {
      dropId,
      reason: "folder-drop-with-no-auto-expanded-rows",
      destinationRow: rowDetails(destinationRow),
    });
    return;
  }
  scheduleRestore(about3Pane, rows, diagnostics, {
    dropId,
    reason: "folder-drop",
  });
  const targetFolder = MailServices.folderLookup.getFolderForURL(
    destinationRow.uri
  );
  if (!targetFolder) {
    diagnostics?.log("drop-pending-transfer-error", {
      dropId,
      reason: "destination-folder-lookup-failed",
      destinationRow: rowDetails(destinationRow),
    });
    return;
  }
  const isReordering =
    destinationRow.classList.contains("reorder-target-before") ||
    destinationRow.classList.contains("reorder-target-after");
  const destinationFolder = isReordering ? targetFolder.parent : targetFolder;
  const move = event.dataTransfer.dropEffect == "move";
  for (let i = 0; i < event.dataTransfer.mozItemCount; i++) {
    const sourceFolder = event.dataTransfer.mozGetDataAt(
      "text/x-moz-folder",
      i
    );
    if (isReordering && sourceFolder.parent.URI == destinationFolder.URI) {
      diagnostics?.log("drop-transfer-not-tracked", {
        dropId,
        reason: "same-parent-reorder",
        sourceFolder: folderDetails(sourceFolder),
        destinationFolder: folderDetails(destinationFolder),
      });
      continue;
    }
    const pending = {
      about3Pane,
      createdAt: Date.now(),
      destinationURIAtDrop: destinationFolder.URI,
      dropId,
      rows,
      move,
      sourceFolder,
      sourceURIAtDrop: sourceFolder.URI,
      destinationFolder,
      transferId: diagnostics?.nextTransferId(),
    };
    pendingTransfers.push(pending);
    diagnostics?.log("pending-transfer-added", {
      dropId,
      transferId: pending.transferId,
      move,
      sourceFolder: folderDetails(sourceFolder),
      destinationFolder: folderDetails(destinationFolder),
      rows: rows.map(rowDetails),
      pendingTransferCount: pendingTransfers.length,
    });
  }
}

function handleFolderMoveCopyCompleted(
  pendingTransfers,
  move,
  sourceFolder,
  destinationFolder,
  diagnostics = null
) {
  const completion = {
    move,
    sourceFolder: folderDetails(sourceFolder),
    destinationFolder: folderDetails(destinationFolder),
  };
  const comparisons = [];
  const matches = [];
  for (let i = pendingTransfers.length - 1; i >= 0; i--) {
    const pending = pendingTransfers[i];
    const comparison = {
      transferId: pending.transferId,
      dropId: pending.dropId,
      ageMs: Date.now() - (pending.createdAt ?? Date.now()),
      moveMatches: pending.move == move,
      sourceObjectMatches: pending.sourceFolder == sourceFolder,
      sourceURIMatches: pending.sourceFolder.URI == sourceFolder.URI,
      sourceURIAtDropMatches: pending.sourceURIAtDrop == sourceFolder.URI,
      destinationObjectMatches:
        pending.destinationFolder == destinationFolder,
      destinationURIMatches:
        pending.destinationFolder.URI == destinationFolder.URI,
      destinationURIAtDropMatches:
        pending.destinationURIAtDrop == destinationFolder.URI,
    };
    comparisons.push(comparison);
    if (
      comparison.moveMatches &&
      comparison.sourceURIMatches &&
      comparison.destinationURIMatches
    ) {
      pendingTransfers.splice(i, 1);
      matches.push(pending.transferId);
      scheduleRestore(
        pending.about3Pane,
        pending.rows,
        diagnostics,
        {
          dropId: pending.dropId,
          transferId: pending.transferId,
          reason: "folder-transfer-completed",
        }
      );
    }
  }
  diagnostics?.log("folder-transfer-completed", {
    completion,
    comparisons,
    matchedTransferIds: matches,
    pendingTransferCount: pendingTransfers.length,
  });
}

function pendingTransferDetails(pendingTransfers, about3Pane) {
  return pendingTransfers
    .filter(pending => !about3Pane || pending.about3Pane == about3Pane)
    .map(pending => ({
      ageMs: Date.now() - pending.createdAt,
      destinationFolder: folderDetails(pending.destinationFolder),
      destinationURIAtDrop: pending.destinationURIAtDrop,
      dropId: pending.dropId,
      move: pending.move,
      rows: pending.rows.map(rowDetails),
      sourceFolder: folderDetails(pending.sourceFolder),
      sourceURIAtDrop: pending.sourceURIAtDrop,
      transferId: pending.transferId,
    }));
}

function attachPaneDiagnostics(
  about3Pane,
  diagnostics,
  pendingTransfers
) {
  const folderTree = about3Pane.folderTree;
  const state = {
    active: false,
    dragId: 0,
    dropSeen: false,
    lastDragOverAt: 0,
    lastDragOverSignature: null,
    timers: new Set(),
  };

  const logPaneState = (type, details = {}) => {
    diagnostics.log(type, {
      ...details,
      dragId: state.dragId || null,
      pane: paneDetails(about3Pane),
      pendingTransfers: pendingTransferDetails(
        pendingTransfers,
        about3Pane
      ),
    });
  };

  const scheduleSnapshot = (delay, reason) => {
    const timer = about3Pane.setTimeout(() => {
      state.timers.delete(timer);
      logPaneState("pane-snapshot", { delay, reason });
      if (reason == "drop" && delay == 2000) {
        state.active = false;
      } else if (
        reason == "dragend" &&
        delay == 500 &&
        !state.dropSeen
      ) {
        state.active = false;
      }
    }, delay);
    state.timers.add(timer);
  };

  const startDrag = reason => {
    if (!state.active) {
      state.active = true;
      state.dragId++;
      state.dropSeen = false;
      state.lastDragOverAt = 0;
      state.lastDragOverSignature = null;
      logPaneState("drag-session-start", { reason });
    }
  };

  const eventDetails = (event, includeFolders = false) => ({
    eventType: event.type,
    target: rowDetails(event.target?.closest?.("li")),
    transfer: dataTransferDetails(event.dataTransfer, includeFolders),
  });

  const onDragStartCapture = event => {
    startDrag("dragstart");
    logPaneState("drag-event", {
      phase: "capture",
      ...eventDetails(event, true),
    });
  };
  const onDragStartBubble = event => {
    logPaneState("drag-event", {
      phase: "bubble",
      ...eventDetails(event, true),
    });
  };
  const onDragEnterCapture = event => {
    startDrag("dragenter");
    logPaneState("drag-event", {
      phase: "capture",
      ...eventDetails(event),
    });
  };
  const onDragOverCapture = event => {
    startDrag("dragover");
    const target = event.target?.closest?.("li");
    const transfer = dataTransferDetails(event.dataTransfer);
    const signature = JSON.stringify({
      targetURI: target?.uri,
      dropEffect: transfer?.dropEffect,
      itemCount: transfer?.mozItemCount,
      types: transfer?.items?.map(item => item.types),
      autoExpandedURIs: about3Pane.folderPane._autoExpandedRows.map(
        row => row.uri
      ),
    });
    const now = Date.now();
    if (
      signature != state.lastDragOverSignature ||
      now - state.lastDragOverAt >= 500
    ) {
      state.lastDragOverSignature = signature;
      state.lastDragOverAt = now;
      logPaneState("drag-event", {
        phase: "capture-sampled",
        ...eventDetails(event),
      });
    }
  };
  const onDragLeaveCapture = event => {
    logPaneState("drag-event", {
      phase: "capture",
      ...eventDetails(event),
    });
  };
  const onDropBubble = event => {
    state.dropSeen = true;
    logPaneState("drag-event", {
      phase: "bubble-after-native-drop",
      ...eventDetails(event, true),
    });
    for (const delay of [0, 100, 500, 2000, 10000]) {
      scheduleSnapshot(delay, "drop");
    }
  };
  const onDragEndCapture = event => {
    logPaneState("drag-event", {
      phase: "capture",
      ...eventDetails(event, true),
    });
    scheduleSnapshot(0, "dragend");
    scheduleSnapshot(500, "dragend");
  };

  folderTree.addEventListener("dragstart", onDragStartCapture, true);
  folderTree.addEventListener("dragstart", onDragStartBubble);
  folderTree.addEventListener("dragenter", onDragEnterCapture, true);
  folderTree.addEventListener("dragover", onDragOverCapture, true);
  folderTree.addEventListener("dragleave", onDragLeaveCapture, true);
  folderTree.addEventListener("drop", onDropBubble);
  folderTree.addEventListener("dragend", onDragEndCapture, true);

  let observer = null;
  if (about3Pane.MutationObserver) {
    observer = new about3Pane.MutationObserver(mutations => {
      if (
        !state.active &&
        !pendingTransfers.some(
          pending => pending.about3Pane == about3Pane
        )
      ) {
        return;
      }
      const changes = [];
      let changesTruncated = false;
      for (const mutation of mutations) {
        const targetRow = mutation.target?.closest?.("li");
        if (
          mutation.type == "attributes" &&
          mutation.oldValue == targetRow?.className
        ) {
          continue;
        }
        const change = {
          mutationType: mutation.type,
          target: rowDetails(targetRow),
        };
        if (mutation.type == "attributes") {
          change.attributeName = mutation.attributeName;
          change.oldValue = mutation.oldValue;
        } else {
          change.addedRows = [...mutation.addedNodes]
            .filter(node => node?.matches?.('li[is="folder-tree-row"]'))
            .map(rowDetails);
          change.removedRows = [...mutation.removedNodes]
            .filter(node => node?.matches?.('li[is="folder-tree-row"]'))
            .map(rowDetails);
        }
        changes.push(change);
        if (changes.length == 100) {
          changesTruncated = true;
          break;
        }
      }
      logPaneState("folder-tree-mutations", {
        changes,
        changesTruncated,
        mutationCount: mutations.length,
      });
    });
    observer.observe(folderTree, {
      attributeFilter: ["class"],
      attributeOldValue: true,
      attributes: true,
      childList: true,
      subtree: true,
    });
  }

  diagnostics.log("pane-diagnostics-attached", {
    pane: paneDetails(about3Pane),
  });

  return () => {
    folderTree.removeEventListener(
      "dragstart",
      onDragStartCapture,
      true
    );
    folderTree.removeEventListener("dragstart", onDragStartBubble);
    folderTree.removeEventListener(
      "dragenter",
      onDragEnterCapture,
      true
    );
    folderTree.removeEventListener(
      "dragover",
      onDragOverCapture,
      true
    );
    folderTree.removeEventListener(
      "dragleave",
      onDragLeaveCapture,
      true
    );
    folderTree.removeEventListener("drop", onDropBubble);
    folderTree.removeEventListener("dragend", onDragEndCapture, true);
    observer?.disconnect();
    for (const timer of state.timers) {
      about3Pane.clearTimeout(timer);
    }
    state.timers.clear();
    diagnostics.log("pane-diagnostics-detached", {
      pane: paneDetails(about3Pane),
    });
  };
}

const LISTENER_ID = "{6f89fbf6-81ec-4d88-8e1f-e5e84de83c27}";
const MESSENGER_URL = "chrome://messenger/content/messenger.xhtml";

var collapseAfterDrop = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {
    const diagnostics = createDiagnostics();
    const attachedPanes = new Map();
    const monitoredBrowsers = new Map();
    const monitoredWindows = new Set();
    const pendingPanes = new WeakSet();
    const pendingTransfers = [];
    let disposed = false;

    const detachPane = about3Pane => {
      const attachment = attachedPanes.get(about3Pane);
      if (!attachment) {
        return;
      }
      about3Pane.folderTree.removeEventListener(
        "drop",
        attachment.dropListener,
        true
      );
      attachment.detachDiagnostics();
      attachedPanes.delete(about3Pane);
      for (let i = pendingTransfers.length - 1; i >= 0; i--) {
        if (pendingTransfers[i].about3Pane == about3Pane) {
          diagnostics.log("pending-transfer-removed", {
            dropId: pendingTransfers[i].dropId,
            reason: "pane-detached",
            transferId: pendingTransfers[i].transferId,
          });
          pendingTransfers.splice(i, 1);
        }
      }
      diagnostics.log("pane-detached", {
        pane: paneDetails(about3Pane),
      });
    };

    const stopMonitoringBrowser = browser => {
      const listener = monitoredBrowsers.get(browser);
      if (!listener) {
        return;
      }
      browser.removeEventListener("load", listener, true);
      monitoredBrowsers.delete(browser);
      diagnostics.log("browser-monitoring-stopped");
    };

    const detachTab = tab => {
      const browser = tab.chromeBrowser;
      if (!browser) {
        return;
      }
      stopMonitoringBrowser(browser);
      detachPane(browser.contentWindow);
    };

    const attachPane = about3Pane => {
      if (disposed || attachedPanes.has(about3Pane)) {
        return;
      }
      if (
        about3Pane.document.readyState != "complete" ||
        !about3Pane.folderTree
      ) {
        diagnostics.log("pane-attachment-deferred", {
          pane: paneDetails(about3Pane),
        });
        if (!pendingPanes.has(about3Pane)) {
          pendingPanes.add(about3Pane);
          about3Pane.addEventListener(
            "load",
            () => {
              pendingPanes.delete(about3Pane);
              attachPane(about3Pane);
            },
            { once: true }
          );
        }
        return;
      }
      const listener = event =>
        handleDrop(
          about3Pane,
          event,
          pendingTransfers,
          diagnostics
        );
      about3Pane.folderTree.addEventListener("drop", listener, true);
      const detachDiagnostics = attachPaneDiagnostics(
        about3Pane,
        diagnostics,
        pendingTransfers
      );
      about3Pane.addEventListener("unload", () => detachPane(about3Pane), {
        once: true,
      });
      attachedPanes.set(about3Pane, {
        detachDiagnostics,
        dropListener: listener,
      });
      diagnostics.log("pane-attached", {
        pane: paneDetails(about3Pane),
      });
    };

    const attachTab = tab => {
      if (disposed || tab.closed) {
        return;
      }
      const browser = tab.chromeBrowser;
      if (!browser) {
        return;
      }
      if (!monitoredBrowsers.has(browser)) {
        const listener = () => attachTab(tab);
        browser.addEventListener("load", listener, true);
        monitoredBrowsers.set(browser, listener);
        diagnostics.log("browser-monitoring-started");
      }
      const about3Pane = browser.contentWindow;
      if (about3Pane?.location.href.startsWith("about:3pane")) {
        attachPane(about3Pane);
      } else {
        diagnostics.log("tab-does-not-contain-three-pane", {
          closed: tab.closed,
          location: about3Pane?.location?.href,
        });
      }
    };

    const tabMonitor = {
      monitorName: LISTENER_ID,
      onTabTitleChanged() {},
      onTabClosing: detachTab,
      onTabOpened: attachTab,
      onTabSwitched: attachTab,
    };

    const uninitWindow = win => {
      for (const tab of win.gTabmail.tabInfo) {
        detachTab(tab);
      }
      monitoredWindows.delete(win);
      diagnostics.log("window-uninitialized");
    };

    const initWindow = win => {
      const tabmail = win.gTabmail;
      if (monitoredWindows.has(win)) {
        return;
      }
      tabmail.registerTabMonitor(tabMonitor);
      monitoredWindows.add(win);
      diagnostics.log("window-initialized", {
        tabCount: tabmail.tabInfo.length,
      });
      for (const tab of tabmail.tabInfo) {
        attachTab(tab);
      }
    };

    const folderListener = {
      folderMoveCopyCompleted(move, sourceFolder, destinationFolder) {
        handleFolderMoveCopyCompleted(
          pendingTransfers,
          move,
          sourceFolder,
          destinationFolder,
          diagnostics
        );
      },
    };

    const cleanup = () => {
      diagnostics.log("cleanup-start", {
        attachedPaneCount: attachedPanes.size,
        monitoredBrowserCount: monitoredBrowsers.size,
        monitoredWindowCount: monitoredWindows.size,
        pendingTransfers: pendingTransferDetails(
          pendingTransfers,
          null
        ),
      });
      disposed = true;
      ExtensionSupport.unregisterWindowListener(LISTENER_ID);
      MailServices.mfn.removeListener(folderListener);
      for (const win of monitoredWindows) {
        win.gTabmail.unregisterTabMonitor(tabMonitor);
        for (const tab of win.gTabmail.tabInfo) {
          detachTab(tab);
        }
      }
      monitoredWindows.clear();
      for (const browser of [...monitoredBrowsers.keys()]) {
        stopMonitoringBrowser(browser);
      }
      for (const about3Pane of [...attachedPanes.keys()]) {
        detachPane(about3Pane);
      }
      pendingTransfers.length = 0;
      diagnostics.log("cleanup-finish");
    };

    this.cleanup = cleanup;
    diagnostics.log("startup", {
      application: {
        buildID: Services.appinfo?.appBuildID,
        name: Services.appinfo?.name,
        platformVersion: Services.appinfo?.platformVersion,
        version: Services.appinfo?.version,
      },
      extension: {
        id: this.extension?.id,
        version: this.extension?.manifest?.version,
      },
      logPath: diagnostics.logPath,
    });
    MailServices.mfn.addListener(
      folderListener,
      MailServices.mfn.folderMoveCopyCompleted
    );
    ExtensionSupport.registerWindowListener(LISTENER_ID, {
      chromeURLs: [MESSENGER_URL],
      onLoadWindow: initWindow,
      onUnloadWindow: uninitWindow,
    });
  }

  onShutdown(isAppShutdown) {
    this.cleanup();
    if (!isAppShutdown) {
      Services.obs.notifyObservers(null, "startupcache-invalidate");
    }
  }
};
