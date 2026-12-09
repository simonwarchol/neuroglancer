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
 * @file Side panel for browsing folders (typically local folders opened through
 * the File System Access API) and showing the zarr arrays and OME-Zarr images
 * they contain.
 *
 * The panel lists one directory at a time. The directory is part of the viewer
 * state, so a shared link opens the same directory (after the recipient is
 * asked to open the folder it is in).
 */

import "#src/ui/dataset_browser.css";

import svg_folder from "ikonate/icons/folder.svg?raw";
import svg_image from "ikonate/icons/image.svg?raw";
import type { KvStoreContext } from "#src/kvstore/context.js";
import {
  FOLDER_KVSTORE_SCHEME,
  formatFolderUrl,
  parseFolderUrlSuffix,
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
import { animationFrameDebounce } from "#src/util/animation_frame_debounce.js";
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

const DEFAULT_DATASET_BROWSER_PANEL_LOCATION: SidePanelLocation = {
  ...DEFAULT_SIDE_PANEL_LOCATION,
  side: "left",
  row: 1,
};

// Maximum number of entries shown for a single directory.
const MAX_CHILDREN = 1000;

// Maximum number of concurrent metadata inspections.
const MAX_CONCURRENT_INSPECTIONS = 8;

export class DatasetBrowserPanelState implements Trackable {
  location = new TrackableSidePanelLocation(
    DEFAULT_DATASET_BROWSER_PANEL_LOCATION,
  );
  // URL of the directory being browsed, e.g. `folder://data/experiment/`, or
  // empty to list the connected folders.
  directory = new TrackableValue<string>("", verifyString);
  changed = new NullarySignal();

  constructor() {
    this.location.changed.add(this.changed.dispatch);
    this.directory.changed.add(this.changed.dispatch);
  }

  restoreState(obj: unknown) {
    if (obj === undefined) return;
    verifyObject(obj);
    this.location.restoreState(obj);
    this.directory.value = verifyOptionalObjectProperty(
      obj,
      "directory",
      verifyString,
      "",
    );
  }

  reset() {
    this.location.reset();
    this.directory.reset();
  }

  toJSON() {
    const obj = this.location.toJSON();
    const directory = this.directory.value;
    if (directory !== "") obj.directory = directory;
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

function makeSvgIcon(svg: string) {
  const element = document.createElement("span");
  element.classList.add("neuroglancer-dataset-browser-icon");
  element.innerHTML = svg;
  element.querySelector("title")?.remove();
  return element;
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

function getBaseName(url: string) {
  const path = getDisplayPath(url);
  return path.substring(path.lastIndexOf("/") + 1);
}

// Parses a `folder://` directory URL; returns undefined for other URLs.
function parseFolderDirectory(url: string) {
  const prefix = `${FOLDER_KVSTORE_SCHEME}:`;
  if (!url.startsWith(prefix) || url.includes("|")) return undefined;
  try {
    const { rootName, path } = parseFolderUrlSuffix(
      url.substring(prefix.length),
    );
    return { rootName, parts: path.split("/").filter((x) => x !== "") };
  } catch {
    return undefined;
  }
}

/** Entry for a folder or dataset in the directory listing. */
class DirectoryEntry {
  element = document.createElement("div");
  info: DatasetNodeInfo | undefined;
  private iconElement = document.createElement("span");

  constructor(
    private panel: DatasetBrowserPanel,
    public url: string,
    name: string,
    options: { optional?: boolean; info?: DatasetNodeInfo } = {},
  ) {
    const { element, iconElement } = this;
    element.classList.add("neuroglancer-dataset-browser-entry");
    iconElement.classList.add("neuroglancer-dataset-browser-icon");
    const nameElement = document.createElement("span");
    nameElement.classList.add("neuroglancer-dataset-browser-name");
    nameElement.textContent = name;
    element.appendChild(iconElement);
    element.appendChild(nameElement);
    element.addEventListener("click", () => this.activate());

    if (options.info !== undefined) {
      this.setInfo(options.info);
      return;
    }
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
        },
        (e) => {
          if (signal.aborted) return;
          if (options.optional) {
            element.remove();
            return;
          }
          element.classList.add("neuroglancer-dataset-browser-error");
          element.title = getErrorMessage(e);
        },
      );
  }

  private setInfo(info: DatasetNodeInfo) {
    this.info = info;
    const { element, iconElement } = this;
    if (info.layerType !== undefined) {
      element.dataset.type = "dataset";
      iconElement.replaceWith((this.iconElement = makeSvgIcon(svg_image)));
      element.title = "Show in the viewer";
      this.panel.registerDatasetEntry(this);
      if (info.expandable) {
        // Datasets can contain other datasets (e.g. the label images of an
        // OME-Zarr image), which are shown by opening the dataset as a folder.
        const open = makeIcon({
          text: "›",
          title: "Show contents",
          onClick: (event) => {
            event.stopPropagation();
            this.panel.navigate(this.url);
          },
        });
        open.classList.add("neuroglancer-dataset-browser-open");
        element.appendChild(open);
      }
    } else if (info.expandable) {
      element.dataset.type = "folder";
      iconElement.replaceWith((this.iconElement = makeSvgIcon(svg_folder)));
    }
  }

  private activate() {
    const { info } = this;
    if (info === undefined) return;
    if (info.layerType !== undefined) {
      this.panel.showDataset(this.url, info);
    } else if (info.expandable) {
      this.panel.navigate(this.url);
    }
  }

  updateShown() {
    const { info } = this;
    if (info === undefined) return;
    this.element.classList.toggle(
      "neuroglancer-dataset-browser-shown",
      this.panel.isShown(getZarrLayerSource(this.url, info)),
    );
  }
}

export class DatasetBrowserPanel extends SidePanel {
  limiter = new Limiter(MAX_CONCURRENT_INSPECTIONS);
  private abortController = new AbortController();
  private requestsElement = document.createElement("div");
  private pathElement = document.createElement("div");
  private listElement = document.createElement("div");
  private datasetEntries: DirectoryEntry[] = [];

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
    const { titleBar, closeButton } = this.addTitleBar({ title: "Files" });
    titleBar.insertBefore(
      makeIcon({
        text: "↻",
        title: "Refresh",
        onClick: () => this.updateListing(),
      }),
      closeButton,
    );

    const body = document.createElement("div");
    body.classList.add("neuroglancer-dataset-browser-body");

    const openButton = makeButton(
      "Open folder…",
      "Choose a folder on this computer or a mounted file server",
      () => runAction(() => this.openFolder()),
    );
    openButton.classList.add("neuroglancer-dataset-browser-open-folder");
    if (!isFolderPickerSupported()) {
      openButton.disabled = true;
      openButton.title =
        "Opening folders requires a Chromium-based browser (Chrome or Edge) and a secure (https:// or localhost) origin";
    }
    body.appendChild(openButton);

    this.requestsElement.classList.add("neuroglancer-dataset-browser-requests");
    body.appendChild(this.requestsElement);

    this.pathElement.classList.add("neuroglancer-dataset-browser-path");
    body.appendChild(this.pathElement);

    this.listElement.classList.add("neuroglancer-dataset-browser-list");
    body.appendChild(this.listElement);

    this.addBody(body);

    const registry = getLocalFolderRegistry();
    const debouncedUpdateFolders = this.registerCancellable(
      animationFrameDebounce(() => {
        this.updateRequests();
        if (this.state.directory.value.trim() === "") this.updateListing();
      }),
    );
    this.registerDisposer(registry.changed.add(debouncedUpdateFolders));
    const debouncedUpdateShown = this.registerCancellable(
      animationFrameDebounce(() => {
        for (const entry of this.datasetEntries) entry.updateShown();
      }),
    );
    this.registerDisposer(
      viewer.layerManager.layersChanged.add(debouncedUpdateShown),
    );
    this.registerDisposer(
      state.directory.changed.add(() => this.updateListing()),
    );
    this.updateRequests();
    this.updateListing();
  }

  disposed() {
    this.abortController.abort();
    super.disposed();
  }

  navigate(url: string) {
    this.state.directory.value = url;
  }

  registerDatasetEntry(entry: DirectoryEntry) {
    this.datasetEntries.push(entry);
    entry.updateShown();
  }

  private async openFolder() {
    const name = await getLocalFolderRegistry().pickFolder();
    if (name === undefined) return;
    const url = formatFolderUrl(name);
    this.navigate(url);
    // If the folder is itself a dataset, show it right away.
    const { signal } = this;
    let info;
    try {
      info = await inspectNode(this.kvStoreContext, url, signal);
    } catch (e) {
      if (signal.aborted) return;
      throw e;
    }
    if (signal.aborted || info.layerType === undefined) return;
    this.showDataset(url, info);
  }

  private async browseFolder(name: string) {
    const registry = getLocalFolderRegistry();
    if (!registry.isConnected(name) && !(await registry.reconnect(name))) {
      return;
    }
    this.navigate(formatFolderUrl(name));
  }

  private updateRequests() {
    const { requestsElement } = this;
    requestsElement.textContent = "";
    for (const name of getLocalFolderRegistry().requestedNames) {
      requestsElement.appendChild(makeFolderRequestElement(name));
    }
  }

  private updatePath(directory: string) {
    const { pathElement } = this;
    pathElement.textContent = "";
    const addCrumb = (text: string, url: string | undefined) => {
      if (pathElement.childElementCount > 0) {
        const separator = document.createElement("span");
        separator.classList.add("neuroglancer-dataset-browser-separator");
        separator.textContent = "›";
        pathElement.appendChild(separator);
      }
      const crumb = document.createElement("span");
      crumb.classList.add("neuroglancer-dataset-browser-crumb");
      crumb.textContent = text;
      if (url !== undefined) {
        crumb.classList.add("neuroglancer-dataset-browser-crumb-link");
        crumb.addEventListener("click", () => this.navigate(url));
      }
      pathElement.appendChild(crumb);
    };
    if (directory === "") {
      pathElement.style.display = "none";
      return;
    }
    pathElement.style.display = "";
    addCrumb("Folders", "");
    const folder = parseFolderDirectory(directory);
    if (folder === undefined) {
      addCrumb(getDisplayPath(directory), undefined);
      return;
    }
    const { rootName, parts } = folder;
    addCrumb(
      rootName,
      parts.length === 0 ? undefined : formatFolderUrl(rootName),
    );
    parts.forEach((part, i) => {
      addCrumb(
        part,
        i === parts.length - 1
          ? undefined
          : formatFolderUrl(rootName, parts.slice(0, i + 1).join("/") + "/"),
      );
    });
  }

  private makeMessage(text: string, isError = false) {
    const message = document.createElement("div");
    message.classList.add("neuroglancer-dataset-browser-message");
    if (isError) message.classList.add("neuroglancer-dataset-browser-error");
    message.textContent = text;
    return message;
  }

  updateListing() {
    this.abortController.abort();
    this.abortController = new AbortController();
    this.datasetEntries = [];
    this.listElement.textContent = "";
    const directory = this.state.directory.value.trim();
    this.updatePath(directory);
    if (directory === "") {
      this.showFolders();
    } else {
      this.loadDirectory(kvstoreEnsureDirectoryPipelineUrl(directory));
    }
  }

  // Lists the folders opened in this browser.
  private showFolders() {
    const { listElement } = this;
    const registry = getLocalFolderRegistry();
    const { folders } = registry;
    if (folders.length === 0) {
      listElement.appendChild(
        this.makeMessage(
          isFolderPickerSupported()
            ? "Open a folder to browse the images it contains."
            : "Opening folders requires Chrome or Edge.",
        ),
      );
      return;
    }
    for (const { name, state } of folders) {
      const entry = document.createElement("div");
      entry.classList.add("neuroglancer-dataset-browser-entry");
      entry.dataset.type = "folder";
      entry.dataset.state = state;
      entry.title =
        state === "connected" ? `Open ${name}` : `Reconnect and open ${name}`;
      entry.appendChild(makeSvgIcon(svg_folder));
      const nameElement = document.createElement("span");
      nameElement.classList.add("neuroglancer-dataset-browser-name");
      nameElement.textContent = name;
      entry.appendChild(nameElement);
      entry.addEventListener("click", () =>
        runAction(() => this.browseFolder(name)),
      );
      const forget = makeIcon({
        text: "×",
        title: "Remove from this list",
        onClick: (event) => {
          event.stopPropagation();
          registry.forget(name);
        },
      });
      forget.classList.add("neuroglancer-dataset-browser-forget");
      entry.appendChild(forget);
      listElement.appendChild(entry);
    }
  }

  private async loadDirectory(url: string) {
    const { listElement, signal } = this;
    // While a shared link waits for its folder to be opened, the request
    // prompt above the listing says what to do.
    const folder = parseFolderDirectory(url);
    const waiting =
      folder !== undefined &&
      !getLocalFolderRegistry().isConnected(folder.rootName);
    const loading = this.makeMessage(waiting ? "" : "Loading…");
    listElement.appendChild(loading);
    let info: DatasetNodeInfo;
    let children;
    try {
      info = await this.limiter.run(() =>
        inspectNode(this.kvStoreContext, url, signal),
      );
      children = info.expandable
        ? await getNodeChildren(this.kvStoreContext, url, info, signal)
        : [];
    } catch (e) {
      if (signal.aborted) return;
      loading.replaceWith(
        this.makeMessage(
          `Cannot open folder: ${getErrorMessage(e)}`,
          /*isError=*/ true,
        ),
      );
      return;
    }
    if (signal.aborted) return;
    listElement.textContent = "";
    // A folder that is itself a dataset (e.g. an OME-Zarr image) is listed
    // first, so that it can be shown.
    if (info.layerType !== undefined) {
      listElement.appendChild(
        new DirectoryEntry(this, url, getBaseName(url), { info }).element,
      );
    } else if (children.length === 0) {
      listElement.appendChild(this.makeMessage("No images in this folder."));
    }
    for (const child of children.slice(0, MAX_CHILDREN)) {
      listElement.appendChild(
        new DirectoryEntry(
          this,
          joinDirectoryUrl(url, child.name),
          child.name,
          {
            optional: child.optional,
          },
        ).element,
      );
    }
    if (children.length > MAX_CHILDREN) {
      listElement.appendChild(
        this.makeMessage(`… ${children.length - MAX_CHILDREN} more not shown`),
      );
    }
  }

  private getLayersWithSource(source: string) {
    return this.viewer.layerManager.managedLayers.filter(
      (managedLayer) =>
        managedLayer.layer?.dataSources.some(
          (dataSource) => dataSource.spec.url === source,
        ) ?? false,
    );
  }

  isShown(source: string) {
    return this.getLayersWithSource(source).some((layer) => layer.visible);
  }

  // Adds the dataset at `url` as a layer, or makes its layers visible if it
  // has already been added.
  showDataset(url: string, info: DatasetNodeInfo) {
    const { viewer } = this;
    const source = getZarrLayerSource(url, info);
    const existing = this.getLayersWithSource(source);
    if (existing.length > 0) {
      for (const managedLayer of existing) managedLayer.setVisible(true);
      return;
    }
    const name = viewer.layerManager.getUniqueLayerName(
      getLayerNameForPath(getDisplayPath(url)),
    );
    const layer = makeLayer(viewer.layerSpecification, name, {
      type: info.layerType,
      source,
    });
    viewer.layerSpecification.add(layer);

    // Replace the empty placeholder layer that the layer bar's "+" button
    // creates (only after adding, so the viewer never becomes empty).
    for (const managedLayer of viewer.layerManager.managedLayers.slice()) {
      const userLayer = managedLayer.layer;
      if (
        managedLayer === layer ||
        userLayer?.type !== "new" ||
        !userLayer.dataSources.every((source) => source.spec.url === "")
      ) {
        continue;
      }
      deleteLayer(managedLayer);
    }
  }
}

function makeFolderRequestElement(name: string) {
  const registry = getLocalFolderRegistry();
  const element = document.createElement("div");
  element.classList.add("neuroglancer-dataset-browser-request");
  const text = document.createElement("div");
  text.textContent = `Open the folder “${name}” to see this view.`;
  element.appendChild(text);
  const buttons = document.createElement("div");
  buttons.classList.add("neuroglancer-dataset-browser-request-buttons");
  if (registry.isKnown(name)) {
    buttons.appendChild(
      makeButton("Reconnect", `Re-open the folder “${name}”`, () =>
        runAction(() => registry.reconnect(name)),
      ),
    );
  }
  const chooseButton = makeButton(
    registry.isKnown(name) ? "Choose…" : `Open “${name}”…`,
    `Choose the folder “${name}” on this computer`,
    () => runAction(() => registry.pickFolder(name)),
  );
  chooseButton.disabled = !isFolderPickerSupported();
  buttons.appendChild(chooseButton);
  element.appendChild(buttons);
  return element;
}

/**
 * Shows a status message for each local folder referenced by the viewer state
 * that is not connected, while the file browser panel (which shows the same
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
