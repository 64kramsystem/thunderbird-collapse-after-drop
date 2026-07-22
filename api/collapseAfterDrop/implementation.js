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

function restoreRows(folderTree, rows) {
  for (const row of rows) {
    folderTree.collapseRow(row);
  }
}

function scheduleRestore(about3Pane, rows) {
  about3Pane.setTimeout(() => restoreRows(about3Pane.folderTree, rows), 0);
}

function handleDrop(about3Pane, event, pendingTransfers) {
  if (event.dataTransfer.dropEffect == "none") {
    return;
  }
  const destinationRow = event.target.closest("li");
  if (!destinationRow) {
    return;
  }
  const types = Array.from(event.dataTransfer.mozTypesAt(0));
  const rows = [...about3Pane.folderPane._autoExpandedRows];
  if (types.includes("text/x-moz-message")) {
    if (rows.length) {
      scheduleRestore(about3Pane, rows);
    }
    return;
  }
  if (!types.includes("text/x-moz-folder")) {
    return;
  }

  if (destinationRow.classList.contains("collapsed")) {
    rows.push(destinationRow);
  }
  if (!rows.length) {
    return;
  }
  scheduleRestore(about3Pane, rows);
  const targetFolder = MailServices.folderLookup.getFolderForURL(
    destinationRow.uri
  );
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
      continue;
    }
    pendingTransfers.push({
      about3Pane,
      rows,
      move,
      sourceFolder,
      destinationFolder,
    });
  }
}

function handleFolderMoveCopyCompleted(
  pendingTransfers,
  move,
  sourceFolder,
  destinationFolder
) {
  for (let i = pendingTransfers.length - 1; i >= 0; i--) {
    const pending = pendingTransfers[i];
    if (
      pending.move == move &&
      pending.sourceFolder.URI == sourceFolder.URI &&
      pending.destinationFolder.URI == destinationFolder.URI
    ) {
      pendingTransfers.splice(i, 1);
      scheduleRestore(pending.about3Pane, pending.rows);
    }
  }
}

const LISTENER_ID = "{6f89fbf6-81ec-4d88-8e1f-e5e84de83c27}";
const MESSENGER_URL = "chrome://messenger/content/messenger.xhtml";

var collapseAfterDrop = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {
    const attachedPanes = new Map();
    const monitoredBrowsers = new Map();
    const monitoredWindows = new Set();
    const pendingPanes = new WeakSet();
    const pendingTransfers = [];
    let disposed = false;

    const detachPane = about3Pane => {
      const listener = attachedPanes.get(about3Pane);
      if (!listener) {
        return;
      }
      about3Pane.folderTree.removeEventListener("drop", listener, true);
      attachedPanes.delete(about3Pane);
      for (let i = pendingTransfers.length - 1; i >= 0; i--) {
        if (pendingTransfers[i].about3Pane == about3Pane) {
          pendingTransfers.splice(i, 1);
        }
      }
    };

    const stopMonitoringBrowser = browser => {
      const listener = monitoredBrowsers.get(browser);
      if (!listener) {
        return;
      }
      browser.removeEventListener("load", listener, true);
      monitoredBrowsers.delete(browser);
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
        handleDrop(about3Pane, event, pendingTransfers);
      about3Pane.folderTree.addEventListener("drop", listener, true);
      about3Pane.addEventListener("unload", () => detachPane(about3Pane), {
        once: true,
      });
      attachedPanes.set(about3Pane, listener);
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
      }
      const about3Pane = browser.contentWindow;
      if (about3Pane?.location.href.startsWith("about:3pane")) {
        attachPane(about3Pane);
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
    };

    const initWindow = win => {
      const tabmail = win.gTabmail;
      if (monitoredWindows.has(win)) {
        return;
      }
      tabmail.registerTabMonitor(tabMonitor);
      monitoredWindows.add(win);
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
          destinationFolder
        );
      },
    };

    const cleanup = () => {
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
    };

    this.cleanup = cleanup;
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
