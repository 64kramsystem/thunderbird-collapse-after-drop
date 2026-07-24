import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const LISTENER_ID = "{6f89fbf6-81ec-4d88-8e1f-e5e84de83c27}";

async function loadExperiment({ folders = new Map() } = {}) {
  const fakeExtensionSupport = {
    listeners: new Map(),
    registerWindowListener(id, listener) {
      this.listeners.set(id, listener);
    },
    unregisterWindowListener(id) {
      this.listeners.delete(id);
    },
  };
  const fakeMfn = {
    folderMoveCopyCompleted: 0x2000,
    listener: null,
    addListener(listener) {
      this.listener = listener;
    },
    removeListener(listener) {
      assert.equal(listener, this.listener);
      this.listener = null;
    },
  };
  const fakeMailServices = {
    mfn: fakeMfn,
    folderLookup: {
      getFolderForURL(uri) {
        return folders.get(uri);
      },
    },
  };
  const sandbox = {
    ChromeUtils: {
      importESModule(specifier) {
        if (specifier === "resource://gre/modules/ExtensionCommon.sys.mjs") {
          return { ExtensionCommon: { ExtensionAPI: class {} } };
        }
        if (specifier === "resource:///modules/ExtensionSupport.sys.mjs") {
          return { ExtensionSupport: fakeExtensionSupport };
        }
        if (specifier === "resource:///modules/MailServices.sys.mjs") {
          return { MailServices: fakeMailServices };
        }
        throw new Error(`unexpected import ${specifier}`);
      },
    },
    Services: { obs: { notifyObservers() {} } },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    await readFile("api/collapseAfterDrop/implementation.js", "utf8"),
    sandbox
  );
  sandbox.fakeExtensionSupport = fakeExtensionSupport;
  sandbox.fakeMailServices = fakeMailServices;
  return sandbox;
}

function createEventTarget() {
  const listeners = [];
  return {
    listeners,
    addEventListener(type, listener, options) {
      listeners.push({ type, listener, options });
    },
    removeEventListener(type, listener, options) {
      const index = listeners.findIndex(
        entry =>
          entry.type === type &&
          entry.listener === listener &&
          entry.options === options
      );
      if (index >= 0) {
        listeners.splice(index, 1);
      }
    },
  };
}

function createBrowser(contentWindow) {
  return Object.assign(createEventTarget(), { contentWindow });
}

test("the Experiment owns its hooks from startup without a background context", async () => {
  const sandbox = await loadExperiment();
  const experiment = new sandbox.collapseAfterDrop();

  experiment.onStartup();

  assert.equal(
    sandbox.fakeExtensionSupport.listeners.has(LISTENER_ID),
    true
  );
  assert.equal(sandbox.fakeMailServices.mfn.listener !== null, true);
  experiment.onShutdown(false);
});

test("restoreRows collapses every row recorded by Thunderbird", async () => {
  const sandbox = await loadExperiment();
  const first = { name: "first" };
  const second = { name: "second" };
  const collapsed = [];
  const folderTree = {
    collapseRow(row) {
      collapsed.push(row);
    },
  };

  sandbox.restoreRows(folderTree, [first, second]);

  assert.deepEqual(collapsed, [first, second]);
});

test("restoreRows continues when a recorded row can no longer be collapsed", async () => {
  const sandbox = await loadExperiment();
  const stale = { name: "stale" };
  const current = { name: "current" };
  const collapsed = [];
  const records = [];
  const diagnostics = {
    log(type, details) {
      records.push({ type, ...details });
    },
  };
  const folderTree = {
    collapseRow(row) {
      if (row === stale) {
        throw new Error("stale row");
      }
      collapsed.push(row);
    },
  };

  sandbox.restoreRows(folderTree, [stale, current], diagnostics, {
    reason: "test",
  });

  assert.deepEqual(collapsed, [current]);
  assert.equal(
    records.some(record => record.type === "restore-row-error"),
    true
  );
  assert.equal(records.at(-1).type, "restore-finish");
});

test("a message drop restores all auto-expanded rows after the native handler", async () => {
  const sandbox = await loadExperiment();
  const rows = [{ name: "first" }, { name: "second" }];
  const collapsed = [];
  const timers = [];
  const about3Pane = {
    folderPane: { _autoExpandedRows: rows },
    folderTree: {
      collapseRow(row) {
        collapsed.push(row);
      },
    },
    setTimeout(callback) {
      timers.push(callback);
    },
  };
  const event = {
    target: { closest: () => ({}) },
    dataTransfer: {
      dropEffect: "move",
      mozTypesAt: () => ["text/x-moz-message"],
    },
  };

  sandbox.handleDrop(about3Pane, event, []);

  assert.deepEqual(collapsed, []);
  assert.equal(timers.length, 1);
  timers.shift()();
  assert.deepEqual(collapsed, rows);
});

test("a folder drop restores again when the asynchronous transfer completes", async () => {
  const source = { URI: "folder://source" };
  const destination = { URI: "folder://destination" };
  const sandbox = await loadExperiment({
    folders: new Map([[destination.URI, destination]]),
  });
  const rows = [{ name: "hovered" }, { name: "destination" }];
  const collapsed = [];
  const timers = [];
  const pendingTransfers = [];
  const about3Pane = {
    folderPane: { _autoExpandedRows: rows },
    folderTree: {
      collapseRow(row) {
        collapsed.push(row);
      },
    },
    setTimeout(callback) {
      timers.push(callback);
    },
  };
  const event = {
    target: {
      closest: () => ({
        uri: destination.URI,
        classList: { contains: () => false },
      }),
    },
    dataTransfer: {
      dropEffect: "move",
      mozItemCount: 1,
      mozTypesAt: () => ["text/x-moz-folder"],
      mozGetDataAt: () => source,
    },
  };

  sandbox.handleDrop(about3Pane, event, pendingTransfers);
  assert.equal(pendingTransfers.length, 1);
  timers.shift()();
  assert.deepEqual(collapsed, rows);

  sandbox.handleFolderMoveCopyCompleted(
    pendingTransfers,
    true,
    source,
    destination
  );
  assert.equal(pendingTransfers.length, 0);
  timers.shift()();
  assert.deepEqual(collapsed, [...rows, ...rows]);
});

test("a folder drop restores a destination that had not expanded during hover", async () => {
  const source = { URI: "folder://source" };
  const destination = { URI: "folder://destination" };
  const sandbox = await loadExperiment({
    folders: new Map([[destination.URI, destination]]),
  });
  const destinationRow = {
    uri: destination.URI,
    classList: { contains: name => name === "collapsed" },
  };
  const collapsed = [];
  const timers = [];
  const pendingTransfers = [];
  const about3Pane = {
    folderPane: { _autoExpandedRows: [] },
    folderTree: {
      collapseRow(row) {
        collapsed.push(row);
      },
    },
    setTimeout(callback) {
      timers.push(callback);
    },
  };
  const event = {
    target: { closest: () => destinationRow },
    dataTransfer: {
      dropEffect: "move",
      mozItemCount: 1,
      mozTypesAt: () => ["text/x-moz-folder"],
      mozGetDataAt: () => source,
    },
  };

  sandbox.handleDrop(about3Pane, event, pendingTransfers);
  assert.equal(pendingTransfers.length, 1);
  sandbox.handleFolderMoveCopyCompleted(
    pendingTransfers,
    true,
    source,
    destination
  );
  for (const timer of timers) {
    timer();
  }
  assert.deepEqual(collapsed, [destinationRow, destinationRow]);
});

test("a rejected drop is left to Thunderbird's native drag-end cleanup", async () => {
  const sandbox = await loadExperiment();
  const timers = [];
  const about3Pane = {
    folderPane: { _autoExpandedRows: [{}] },
    folderTree: { collapseRow() {} },
    setTimeout(callback) {
      timers.push(callback);
    },
  };
  const event = {
    dataTransfer: {
      dropEffect: "none",
      mozTypesAt: () => ["text/x-moz-message"],
    },
  };

  sandbox.handleDrop(about3Pane, event, []);

  assert.equal(timers.length, 0);
});

test("a drop outside a folder row is ignored", async () => {
  const sandbox = await loadExperiment();
  const timers = [];
  const about3Pane = {
    folderPane: { _autoExpandedRows: [{}] },
    folderTree: { collapseRow() {} },
    setTimeout(callback) {
      timers.push(callback);
    },
  };
  const event = {
    target: { closest: () => null },
    dataTransfer: {
      dropEffect: "move",
      mozTypesAt: () => ["text/x-moz-message"],
    },
  };

  sandbox.handleDrop(about3Pane, event, []);

  assert.equal(timers.length, 0);
});

test("a drop with no auto-expanded rows does no work", async () => {
  const sandbox = await loadExperiment();
  const timers = [];
  const about3Pane = {
    folderPane: { _autoExpandedRows: [] },
    folderTree: { collapseRow() {} },
    setTimeout(callback) {
      timers.push(callback);
    },
  };
  const event = {
    target: { closest: () => ({}) },
    dataTransfer: {
      dropEffect: "move",
      mozTypesAt: () => ["text/x-moz-message"],
    },
  };

  sandbox.handleDrop(about3Pane, event, []);

  assert.equal(timers.length, 0);
});

test("unrelated folder completion notifications are ignored", async () => {
  const sandbox = await loadExperiment();
  const source = { URI: "folder://source" };
  const destination = { URI: "folder://destination" };
  const timers = [];
  const pending = {
    about3Pane: {
      folderTree: { collapseRow() {} },
      setTimeout(callback) {
        timers.push(callback);
      },
    },
    rows: [{}],
    move: true,
    sourceFolder: source,
    destinationFolder: destination,
  };

  for (const completion of [
    [false, source, destination],
    [true, { URI: "folder://other" }, destination],
    [true, source, { URI: "folder://other" }],
  ]) {
    const pendingTransfers = [pending];
    sandbox.handleFolderMoveCopyCompleted(
      pendingTransfers,
      ...completion
    );
    assert.equal(pendingTransfers.length, 1);
  }
  assert.equal(timers.length, 0);
});

test("completion diagnostics preserve URI and object mismatch evidence", async () => {
  const sandbox = await loadExperiment();
  const records = [];
  const diagnostics = {
    log(type, details) {
      records.push({ type, ...details });
    },
  };
  const pendingTransfers = [
    {
      about3Pane: {},
      createdAt: Date.now(),
      destinationFolder: { URI: "folder://destination" },
      destinationURIAtDrop: "folder://destination",
      dropId: "drop-1",
      move: true,
      rows: [],
      sourceFolder: { URI: "folder://source-after-drop" },
      sourceURIAtDrop: "folder://source-at-drop",
      transferId: "transfer-1",
    },
  ];

  sandbox.handleFolderMoveCopyCompleted(
    pendingTransfers,
    true,
    { URI: "folder://source-at-drop" },
    { URI: "folder://destination" },
    diagnostics
  );

  assert.equal(pendingTransfers.length, 1);
  const record = records.find(
    candidate => candidate.type === "folder-transfer-completed"
  );
  assert.equal(record.matchedTransferIds.length, 0);
  assert.equal(record.comparisons[0].sourceObjectMatches, false);
  assert.equal(record.comparisons[0].sourceURIMatches, false);
  assert.equal(record.comparisons[0].sourceURIAtDropMatches, true);
  assert.equal(record.comparisons[0].destinationURIMatches, true);
});

test("one completion clears every matching pending restoration", async () => {
  const sandbox = await loadExperiment();
  const source = { URI: "folder://source" };
  const destination = { URI: "folder://destination" };
  const timers = [];
  const createPending = row => ({
    about3Pane: {
      folderTree: { collapseRow() {} },
      setTimeout(callback) {
        timers.push(callback);
      },
    },
    rows: [row],
    move: true,
    sourceFolder: source,
    destinationFolder: destination,
  });
  const pendingTransfers = [createPending({}), createPending({})];

  sandbox.handleFolderMoveCopyCompleted(
    pendingTransfers,
    true,
    source,
    destination
  );

  assert.equal(pendingTransfers.length, 0);
  assert.equal(timers.length, 2);
});

test("folder reorders track only a cross-parent transfer", async () => {
  const targetParent = { URI: "folder://target-parent" };
  const target = { URI: "folder://target", parent: targetParent };
  const sourceParent = { URI: "folder://source-parent" };
  const source = { URI: "folder://source", parent: sourceParent };
  const sandbox = await loadExperiment({
    folders: new Map([[target.URI, target]]),
  });
  const targetRow = {
    uri: target.URI,
    classList: {
      contains: name => name === "reorder-target-before",
    },
  };
  const timers = [];
  const about3Pane = {
    folderPane: { _autoExpandedRows: [{}] },
    folderTree: { collapseRow() {} },
    setTimeout(callback) {
      timers.push(callback);
    },
  };
  const event = {
    target: { closest: () => targetRow },
    dataTransfer: {
      dropEffect: "move",
      mozItemCount: 1,
      mozTypesAt: () => ["text/x-moz-folder"],
      mozGetDataAt: () => source,
    },
  };

  const crossParentTransfers = [];
  sandbox.handleDrop(about3Pane, event, crossParentTransfers);
  assert.equal(crossParentTransfers[0].destinationFolder, targetParent);

  source.parent = targetParent;
  const sameParentTransfers = [];
  sandbox.handleDrop(about3Pane, event, sameParentTransfers);
  assert.equal(sameParentTransfers.length, 0);
  assert.equal(timers.length, 2);
});

test("the Experiment attaches to three-pane tabs and removes every hook", async () => {
  const sandbox = await loadExperiment();
  const folderTree = createEventTarget();
  const about3Pane = Object.assign(createEventTarget(), {
    document: { readyState: "complete" },
    location: { href: "about:3pane" },
    folderTree,
    folderPane: { _autoExpandedRows: [] },
  });
  const browser = createBrowser(about3Pane);
  const tab = { chromeBrowser: browser };
  const tabmail = {
    tabInfo: [tab],
    monitor: null,
    registerTabMonitor(monitor) {
      this.monitor = monitor;
    },
    unregisterTabMonitor(monitor) {
      assert.equal(monitor, this.monitor);
      this.monitor = null;
    },
  };
  const window = { gTabmail: tabmail };
  const experiment = new sandbox.collapseAfterDrop();
  experiment.onStartup();
  const windowListener = sandbox.fakeExtensionSupport.listeners.get(
    LISTENER_ID
  );
  windowListener.onLoadWindow(window);

  assert.equal(tabmail.monitor.monitorName, LISTENER_ID);
  assert.deepEqual(
    folderTree.listeners.map(({ type, options }) => ({ type, options })),
    [
      { type: "drop", options: true },
      { type: "dragstart", options: true },
      { type: "dragstart", options: undefined },
      { type: "dragenter", options: true },
      { type: "dragover", options: true },
      { type: "dragleave", options: true },
      { type: "drop", options: undefined },
      { type: "dragend", options: true },
    ]
  );
  assert.equal(
    typeof sandbox.fakeMailServices.mfn.listener.folderMoveCopyCompleted,
    "function"
  );

  experiment.onShutdown(false);

  assert.equal(tabmail.monitor, null);
  assert.equal(browser.listeners.length, 0);
  assert.equal(folderTree.listeners.length, 0);
  assert.equal(sandbox.fakeExtensionSupport.listeners.size, 0);
  assert.equal(sandbox.fakeMailServices.mfn.listener, null);
});

test("a newly opened three-pane tab attaches after it finishes loading", async () => {
  const sandbox = await loadExperiment();
  const tabmail = {
    tabInfo: [],
    registerTabMonitor(monitor) {
      this.monitor = monitor;
    },
    unregisterTabMonitor() {},
  };
  const experiment = new sandbox.collapseAfterDrop();
  experiment.onStartup();
  sandbox.fakeExtensionSupport.listeners
    .get(LISTENER_ID)
    .onLoadWindow({ gTabmail: tabmail });

  const about3Pane = Object.assign(createEventTarget(), {
    document: { readyState: "loading" },
    location: { href: "about:3pane" },
  });
  const browser = createBrowser(about3Pane);
  tabmail.monitor.onTabOpened({ chromeBrowser: browser });

  const loadListener = about3Pane.listeners.find(entry => entry.type === "load");
  assert.equal(typeof loadListener.listener, "function");
  const folderTree = createEventTarget();
  about3Pane.document.readyState = "complete";
  about3Pane.folderTree = folderTree;
  about3Pane.folderPane = { _autoExpandedRows: [] };
  loadListener.listener();
  assert.equal(folderTree.listeners[0].type, "drop");

  experiment.onShutdown(false);
});

test("a cold-start tab attaches when its browser reaches about:3pane", async () => {
  const sandbox = await loadExperiment();
  const browser = createBrowser({ location: { href: "about:blank" } });
  const tab = { chromeBrowser: browser };
  const tabmail = {
    tabInfo: [tab],
    registerTabMonitor(monitor) {
      this.monitor = monitor;
    },
    unregisterTabMonitor() {},
  };
  const experiment = new sandbox.collapseAfterDrop();
  experiment.onStartup();
  sandbox.fakeExtensionSupport.listeners
    .get(LISTENER_ID)
    .onLoadWindow({ gTabmail: tabmail });

  assert.equal(browser.listeners.length, 1);
  assert.equal(browser.listeners[0].type, "load");
  assert.equal(browser.listeners[0].options, true);

  browser.listeners[0].listener();
  assert.equal(browser.listeners.length, 1);

  const firstFolderTree = createEventTarget();
  const firstPane = Object.assign(createEventTarget(), {
    document: { readyState: "complete" },
    location: { href: "about:3pane" },
    folderTree: firstFolderTree,
    folderPane: { _autoExpandedRows: [] },
  });
  browser.contentWindow = firstPane;
  browser.listeners[0].listener();

  assert.equal(firstFolderTree.listeners.length, 8);
  browser.listeners[0].listener();
  assert.equal(firstFolderTree.listeners.length, 8);

  firstPane.listeners.find(entry => entry.type === "unload").listener();
  const secondFolderTree = createEventTarget();
  browser.contentWindow = Object.assign(createEventTarget(), {
    document: { readyState: "complete" },
    location: { href: "about:3pane" },
    folderTree: secondFolderTree,
    folderPane: { _autoExpandedRows: [] },
  });
  browser.listeners[0].listener();

  assert.equal(firstFolderTree.listeners.length, 0);
  assert.equal(secondFolderTree.listeners.length, 8);

  experiment.onShutdown(false);
  assert.equal(browser.listeners.length, 0);
  assert.equal(secondFolderTree.listeners.length, 0);
});

test("closing a tab removes its pending browser listener", async () => {
  const sandbox = await loadExperiment();
  const browser = createBrowser({ location: { href: "about:blank" } });
  const tab = { chromeBrowser: browser };
  const tabmail = {
    tabInfo: [],
    registerTabMonitor(monitor) {
      this.monitor = monitor;
    },
    unregisterTabMonitor() {},
  };
  const experiment = new sandbox.collapseAfterDrop();
  experiment.onStartup();
  sandbox.fakeExtensionSupport.listeners
    .get(LISTENER_ID)
    .onLoadWindow({ gTabmail: tabmail });

  tabmail.monitor.onTabOpened(tab);
  assert.equal(browser.listeners.length, 1);
  tabmail.monitor.onTabClosing(tab);
  assert.equal(browser.listeners.length, 0);

  experiment.onShutdown(false);
});

test("a closed mail window is not touched during later cleanup", async () => {
  const sandbox = await loadExperiment();
  let unregisterCalls = 0;
  const browser = createBrowser({ location: { href: "about:blank" } });
  const tabmail = {
    tabInfo: [{ chromeBrowser: browser }],
    registerTabMonitor() {},
    unregisterTabMonitor() {
      unregisterCalls++;
    },
  };
  const win = { gTabmail: tabmail };
  const experiment = new sandbox.collapseAfterDrop();
  experiment.onStartup();
  const windowListener = sandbox.fakeExtensionSupport.listeners.get(
    LISTENER_ID
  );
  windowListener.onLoadWindow(win);

  assert.equal(browser.listeners.length, 1);
  windowListener.onUnloadWindow(win);
  assert.equal(browser.listeners.length, 0);
  experiment.onShutdown(false);

  assert.equal(unregisterCalls, 0);
});

test("startup with a content tab still registers and cleans up the monitor", async () => {
  const sandbox = await loadExperiment();
  let unregisterCalls = 0;
  const contentTab = { browser: {} };
  const tabmail = {
    tabInfo: [contentTab],
    registerTabMonitor(monitor) {
      this.monitor = monitor;
      monitor.onTabSwitched(contentTab);
    },
    unregisterTabMonitor(monitor) {
      assert.equal(monitor, this.monitor);
      unregisterCalls++;
    },
  };
  const experiment = new sandbox.collapseAfterDrop();
  experiment.onStartup();
  const windowListener = sandbox.fakeExtensionSupport.listeners.get(
    LISTENER_ID
  );

  windowListener.onLoadWindow({ gTabmail: tabmail });
  experiment.onShutdown(false);

  assert.equal(unregisterCalls, 1);
});
