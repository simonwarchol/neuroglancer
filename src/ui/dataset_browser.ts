/**
 * @license
 * Copyright 2026 Google Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @file Side panel for browsing a zarr hierarchy (typically in a local folder
 * opened through the File System Access API) and adding its arrays and
 * OME-Zarr images as layers.
 */

import "#src/ui/dataset_browser.css";

import type { KvStoreContext } from "#src/kvstore/context.js";
import {
  FOLDER_KVSTORE_SCHEME,
  formatFolderUrl,
} from "#src/kvstore/folder/common.js";
import {
  getLocalFolderRegistry,
  isFolderPickerSupported,
} from "#src/kvstore/folder/registry.js";
import { kvstoreEnsureDirectoryPipelineUrl } from "#src/kvstore/url.js";
import { deleteLayer, makeLayer } from "#src/layer/index.js";
import { StatusMessage } from "#src/status.js";
import type { WatchableValueInterface } from "#src/trackable_value.js";
import { TrackableValue } from "#src/trackable_value.js";
import type { DatasetNodeInfo } from "#src/ui/dataset_browser_model.js";
import {
  getLayerNameForPath,
  getNodeChildren,
  getZarrLayerSource,
  inspectNode,
  joinDirectoryUrl,
} from "#src/ui/dataset_browser_model.js";
import type { SidePanelManager } from "#src/ui/side_panel.js";
import { SidePanel } from "#src/ui/side_panel.js";
import type { SidePanelLocation } from "#src/ui/side_panel_location.js";
import {
  DEFAULT_SIDE_PANEL_LOCATION,
  TrackableSidePanelLocation,
} from "#src/ui/side_panel_location.js";
import { RefCounted } from "#src/util/disposable.js";
import {
  emptyToUndefined,
  verifyObject,
  verifyOptionalObjectProperty,
  verifyString,
} from "#src/util/json.js";
import { NullarySignal } from "#src/util/signal.js";
import type { Trackable } from "#src/util/trackable.js";
import type { Viewer } from "#src/viewer.js";
import { makeIcon } from "#src/widget/icon.js";
import { TextInputWidget } from "#src/widget/text_input.js";

const DEFAULT_DATASET_BROWSER_PANEL_LOCATION: SidePanelLocation = {
  ...DEFAULT_SIDE_PANEL_LOCATION,
  side: "left",
  row: 1,
  visible: true,
};

// Maximum number of children shown for a single directory.
const MAX_CHILDREN = 1000;

// Maximum number of concurrent metadata inspections.
const MAX_CONCURRENT_INSPECTIONS = 8;

export class DatasetBrowserPanelState implements Trackable {
  location = new TrackableSidePanelLocation(
    DEFAULT_DATASET_BROWSER_PANEL_LOCATION,
  );
  // URL of the directory shown at the root of the tree, e.g. `folder://data/`.
  root = new TrackableValue<string>("", verifyString);
  changed = new NullarySignal();

  constructor() {
    this.location.changed.add(this.changed.dispatch);
    this.root.changed.add(this.changed.dispatch);
  }

  restoreState(obj: unknown) {
    if (obj === undefined) return;
    verifyObject(obj);
    this.location.restoreState(obj);
    this.root.value = verifyOptionalObjectProperty(
      obj,
      "root",
      verifyString,
      "",
    );
  }

  reset() {
    this.location.reset();
    this.root.reset();
  }

  toJSON() {
    const obj = this.location.toJSON();
    const root = this.root.value;
    if (root !== "") obj.root = root;
    return emptyToUndefined(obj);
  }
}

class Limiter {
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(private limit: number) {}

  async run<T>(callback: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    ++this.active;
    try {
      return await callback();
    } finally {
      --this.active;
      this.queue.shift()?.();
    }
  }
}

function getErrorMessage(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function runAction(action: () => Promise<unknown>) {
  action().catch((e) => {
    StatusMessage.showTemporaryMessage(getErrorMessage(e), 5000);
  });
}

function makeButton(text: string, title: string, onClick: () => void) {
  const button = document.createElement("button");
  button.textContent = text;
  button.title = title;
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick();
  });
  return button;
}

// Human-readable path for a URL, used for display and layer names.
function getDisplayPath(url: string) {
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    // Use the URL as is.
  }
  return decoded
    .split("|")
    .map((part) => part.replace(/^[a-z][a-z0-9+.-]*:(\/\/)?/i, ""))
    .join("/")
    .replace(/\/+$/, "");
}

class DatasetTreeNode {
  element = document.createElement("div");
  private row = document.createElement("div");
  private toggleElement = document.createElement("span");
  private labelElement = document.createElement("span");
  private detailsElement = document.createElement("div");
  private addButton: HTMLElement;
  private childrenElement = document.createElement("div");
  private info: DatasetNodeInfo | undefined;
  private expanded = false;
  private childrenRequested = false;

  constructor(
    private panel: DatasetBrowserPanel,
    public url: string,
    name: string,
    private depth: number,
    options: { optional?: boolean; expand?: boolean } = {},
  ) {
    const { element, row, toggleElement, labelElement, detailsElement } = this;
    element.classList.add("neuroglancer-dataset-browser-node");
    row.classList.add("neuroglancer-dataset-browser-row");
    row.style.paddingLeft = `${depth * 14 + 4}px`;
    row.title = url;
    toggleElement.classList.add("neuroglancer-dataset-browser-toggle");
    const nameElement = document.createElement("span");
    nameElement.classList.add("neuroglancer-dataset-browser-name");
    nameElement.textContent = name;
    labelElement.classList.add("neuroglancer-dataset-browser-kind");
    labelElement.textContent = "…";
    detailsElement.classList.add("neuroglancer-dataset-browser-details");
    this.addButton = makeIcon({
      text: "+",
      title: "Add as layer",
      onClick: (event) => {
        event.stopPropagation();
        this.addLayer();
      },
    });
    this.addButton.classList.add("neuroglancer-dataset-browser-add");
    this.addButton.style.visibility = "hidden";
    const main = document.createElement("div");
    main.classList.add("neuroglancer-dataset-browser-main");
    const line = document.createElement("div");
    line.classList.add("neuroglancer-dataset-browser-line");
    line.appendChild(nameElement);
    line.appendChild(labelElement);
    main.appendChild(line);
    main.appendChild(detailsElement);
    row.appendChild(toggleElement);
    row.appendChild(main);
    row.appendChild(this.addButton);
    element.appendChild(row);
    this.childrenElement.classList.add("neuroglancer-dataset-browser-children");
    this.childrenElement.style.display = "none";
    element.appendChild(this.childrenElement);
    row.addEventListener("click", () => this.toggle());
    row.addEventListener("dblclick", (event) => {
      if (this.info?.layerType === undefined) return;
      event.preventDefault();
      this.addLayer();
    });

    const { signal } = panel;
    panel.limiter
      .run(() => inspectNode(panel.kvStoreContext, url, signal))
      .then(
        (info) => {
          if (options.optional && info.kind === "directory") {
            element.remove();
            return;
          }
          this.setInfo(info);
          if (options.expand && info.expandable) this.toggle();
        },
        (e) => {
          if (signal.aborted) return;
          if (options.optional) {
            element.remove();
            return;
          }
          labelElement.textContent = "error";
          labelElement.classList.add("neuroglancer-dataset-browser-error");
          detailsElement.textContent = getErrorMessage(e);
        },
      );
  }

  private setInfo(info: DatasetNodeInfo) {
    this.info = info;
    const { labelElement, detailsElement } = this;
    labelElement.textContent = info.label;
    labelElement.dataset.kind = info.kind;
    detailsElement.textContent = info.details ?? "";
    this.toggleElement.textContent = info.expandable ? "▸" : "";
    if (info.layerType !== undefined) {
      this.addButton.style.visibility = "";
      this.row.classList.add("neuroglancer-dataset-browser-openable");
    }
  }

  private toggle() {
    const { info } = this;
    if (info === undefined || !info.expandable) return;
    this.expanded = !this.expanded;
    this.toggleElement.textContent = this.expanded ? "▾" : "▸";
    this.childrenElement.style.display = this.expanded ? "" : "none";
    if (this.expanded && !this.childrenRequested) {
      this.childrenRequested = true;
      this.loadChildren(info);
    }
  }

  private makeMessage(text: string, isError = false) {
    const message = document.createElement("div");
    message.classList.add("neuroglancer-dataset-browser-message");
    if (isError) message.classList.add("neuroglancer-dataset-browser-error");
    message.style.paddingLeft = this.row.style.paddingLeft;
    message.textContent = text;
    return message;
  }

  private async loadChildren(info: DatasetNodeInfo) {
    const { childrenElement, panel } = this;
    const { signal } = panel;
    childrenElement.appendChild(this.makeMessage("Loading…"));
    let children;
    try {
      children = await getNodeChildren(
        panel.kvStoreContext,
        this.url,
        info,
        signal,
      );
    } catch (e) {
      if (signal.aborted) return;
      childrenElement.textContent = "";
      childrenElement.appendChild(
        this.makeMessage(
          `Cannot list contents: ${getErrorMessage(e)}`,
          /*isError=*/ true,
        ),
      );
      return;
    }
    if (signal.aborted) return;
    childrenElement.textContent = "";
    if (children.length === 0) {
      childrenElement.appendChild(this.makeMessage("(empty)"));
      return;
    }
    for (const child of children.slice(0, MAX_CHILDREN)) {
      const node = new DatasetTreeNode(
        panel,
        joinDirectoryUrl(this.url, child.name),
        child.name,
        this.depth + 1,
        { optional: child.optional },
      );
      childrenElement.appendChild(node.element);
    }
    if (children.length > MAX_CHILDREN) {
      childrenElement.appendChild(
        this.makeMessage(`… ${children.length - MAX_CHILDREN} more not shown`),
      );
    }
  }

  private addLayer() {
    const { info } = this;
    if (info?.layerType === undefined) return;
    this.panel.addLayer(this.url, info);
  }
}

export class DatasetBrowserPanel extends SidePanel {
  limiter = new Limiter(MAX_CONCURRENT_INSPECTIONS);
  private abortController = new AbortController();
  private requestsElement = document.createElement("div");
  private foldersElement = document.createElement("div");
  private treeElement = document.createElement("div");
  private folderUpdateScheduled = false;

  get signal() {
    return this.abortController.signal;
  }

  get kvStoreContext(): KvStoreContext {
    return this.viewer.dataSourceProvider.sharedKvStoreContext.kvStoreContext;
  }

  constructor(
    sidePanelManager: SidePanelManager,
    public state: DatasetBrowserPanelState,
    public viewer: Viewer,
  ) {
    super(sidePanelManager, state.location);
    const { titleBar, closeButton } = this.addTitleBar({
      title: "Dataset browser",
    });
    titleBar.insertBefore(
      makeIcon({
        text: "↻",
        title: "Refresh",
        onClick: () => this.rebuildTree(),
      }),
      closeButton,
    );

    const body = document.createElement("div");
    body.classList.add("neuroglancer-dataset-browser-body");

    const toolbar = document.createElement("div");
    toolbar.classList.add("neuroglancer-dataset-browser-toolbar");
    const openButton = makeButton(
      "Open local folder…",
      "Choose a folder on this computer or a mounted file server",
      () => runAction(() => this.openFolder()),
    );
    if (!isFolderPickerSupported()) {
      openButton.disabled = true;
      openButton.title =
        "Opening local folders requires a Chromium-based browser (Chrome or Edge) and a secure (https:// or localhost) origin";
    }
    toolbar.appendChild(openButton);
    body.appendChild(toolbar);

    this.requestsElement.classList.add("neuroglancer-dataset-browser-requests");
    body.appendChild(this.requestsElement);

    this.foldersElement.classList.add("neuroglancer-dataset-browser-folders");
    body.appendChild(this.foldersElement);

    const rootWidget = this.registerDisposer(new TextInputWidget(state.root));
    rootWidget.element.classList.add("neuroglancer-dataset-browser-root");
    rootWidget.element.placeholder = `${FOLDER_KVSTORE_SCHEME}://name/ or https://host/path/`;
    rootWidget.element.title =
      "Location to browse: a connected local folder, or any zarr URL supported by Neuroglancer";
    body.appendChild(rootWidget.element);

    this.treeElement.classList.add("neuroglancer-dataset-browser-tree");
    body.appendChild(this.treeElement);

    const footer = document.createElement("div");
    footer.classList.add("neuroglancer-dataset-browser-footer");
    footer.textContent =
      "Click + (or double-click) to add a layer. To share, copy the viewer URL: " +
      "recipients are asked to open the same folder.";
    body.appendChild(footer);

    this.addBody(body);

    const registry = getLocalFolderRegistry();
    this.registerDisposer(
      registry.changed.add(() => this.scheduleFolderUpdate()),
    );
    this.registerDisposer(state.root.changed.add(() => this.rebuildTree()));
    this.updateFolders();
    this.rebuildTree();
  }

  disposed() {
    this.abortController.abort();
    super.disposed();
  }

  private async openFolder(rootName?: string) {
    const name = await getLocalFolderRegistry().pickFolder(rootName);
    if (name !== undefined && rootName === undefined) {
      this.state.root.value = formatFolderUrl(name);
    }
  }

  private async browseFolder(name: string) {
    const registry = getLocalFolderRegistry();
    if (!registry.isConnected(name) && !(await registry.reconnect(name))) {
      return;
    }
    this.state.root.value = formatFolderUrl(name);
  }

  private scheduleFolderUpdate() {
    if (this.folderUpdateScheduled) return;
    this.folderUpdateScheduled = true;
    requestAnimationFrame(() => {
      this.folderUpdateScheduled = false;
      if (!this.wasDisposed) this.updateFolders();
    });
  }

  private updateFolders() {
    const registry = getLocalFolderRegistry();
    const { requestsElement, foldersElement } = this;

    requestsElement.textContent = "";
    for (const name of registry.requestedNames) {
      requestsElement.appendChild(makeFolderRequestElement(name));
    }

    foldersElement.textContent = "";
    for (const { name, state } of registry.folders) {
      const chip = document.createElement("div");
      chip.classList.add("neuroglancer-dataset-browser-folder");
      chip.dataset.state = state;
      chip.title =
        state === "connected"
          ? `Browse ${formatFolderUrl(name)}`
          : `Reconnect and browse ${formatFolderUrl(name)}`;
      const label = document.createElement("span");
      label.textContent = state === "connected" ? name : `⟳ ${name}`;
      chip.appendChild(label);
      chip.addEventListener("click", () =>
        runAction(() => this.browseFolder(name)),
      );
      const forget = document.createElement("span");
      forget.classList.add("neuroglancer-dataset-browser-forget");
      forget.textContent = "×";
      forget.title = "Forget this folder";
      forget.addEventListener("click", (event) => {
        event.stopPropagation();
        registry.forget(name);
      });
      chip.appendChild(forget);
      foldersElement.appendChild(chip);
    }
  }

  rebuildTree() {
    this.abortController.abort();
    this.abortController = new AbortController();
    const { treeElement } = this;
    treeElement.textContent = "";
    const root = this.state.root.value.trim();
    if (root === "") {
      const message = document.createElement("div");
      message.classList.add("neuroglancer-dataset-browser-message");
      message.textContent = isFolderPickerSupported()
        ? "Open a local folder to browse the zarr datasets it contains."
        : "Enter the URL of a zarr dataset or directory to browse.";
      treeElement.appendChild(message);
      return;
    }
    const url = kvstoreEnsureDirectoryPipelineUrl(root);
    const node = new DatasetTreeNode(this, url, getDisplayPath(url), 0, {
      expand: true,
    });
    treeElement.appendChild(node.element);
  }

  addLayer(url: string, info: DatasetNodeInfo) {
    const { viewer } = this;
    const name = viewer.layerManager.getUniqueLayerName(
      getLayerNameForPath(getDisplayPath(url)),
    );
    const layer = makeLayer(viewer.layerSpecification, name, {
      type: info.layerType,
      source: getZarrLayerSource(url, info),
    });
    viewer.layerSpecification.add(layer);

    // Replace the empty placeholder layer that the viewer creates when it has
    // no layers (only after adding, so the viewer never becomes empty).
    for (const managedLayer of viewer.layerManager.managedLayers.slice()) {
      const userLayer = managedLayer.layer;
      if (
        managedLayer === layer ||
        userLayer?.type !== "new" ||
        !userLayer.dataSources.every((source) => source.spec.url === "")
      ) {
        continue;
      }
      if (viewer.selectedLayer.layer === managedLayer) {
        viewer.selectedLayer.layer = layer;
      }
      deleteLayer(managedLayer);
    }
  }
}

function makeFolderRequestElement(name: string) {
  const registry = getLocalFolderRegistry();
  const element = document.createElement("div");
  element.classList.add("neuroglancer-dataset-browser-request");
  const text = document.createElement("span");
  text.textContent = `This view uses data in the local folder "${name}". `;
  element.appendChild(text);
  if (registry.isKnown(name)) {
    element.appendChild(
      makeButton("Reconnect", `Re-open the folder "${name}"`, () =>
        runAction(() => registry.reconnect(name)),
      ),
    );
  }
  const chooseButton = makeButton(
    registry.isKnown(name) ? "Choose…" : "Open folder…",
    `Choose the folder to use as "${name}"`,
    () => runAction(() => registry.pickFolder(name)),
  );
  chooseButton.disabled = !isFolderPickerSupported();
  element.appendChild(chooseButton);
  return element;
}

/**
 * Shows a status message for each local folder referenced by the viewer state
 * that is not connected, while the dataset browser panel (which shows the same
 * prompt) is hidden.
 */
export class LocalFolderRequestPrompt extends RefCounted {
  private messages = new Map<string, StatusMessage>();
  private timer: number | undefined;

  constructor(private panelVisible: WatchableValueInterface<boolean>) {
    super();
    const schedule = () => this.scheduleUpdate();
    this.registerDisposer(getLocalFolderRegistry().changed.add(schedule));
    this.registerDisposer(panelVisible.changed.add(schedule));
    this.scheduleUpdate();
  }

  private scheduleUpdate() {
    // Debounce, since requests may be briefly cancelled and retried.
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      this.update();
    }, 250);
  }

  private update() {
    const registry = getLocalFolderRegistry();
    const names = new Set(
      this.panelVisible.value ? [] : registry.requestedNames,
    );
    for (const [name, message] of this.messages) {
      if (
        names.has(name) &&
        registry.isKnown(name) === (message.element.dataset.known === "true")
      ) {
        continue;
      }
      message.dispose();
      this.messages.delete(name);
    }
    for (const name of names) {
      if (this.messages.has(name)) continue;
      const message = new StatusMessage();
      message.element.dataset.known = String(registry.isKnown(name));
      message.element.appendChild(makeFolderRequestElement(name));
      message.setVisible(true);
      this.messages.set(name, message);
    }
  }

  disposed() {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    for (const message of this.messages.values()) message.dispose();
    this.messages.clear();
    super.disposed();
  }
}
