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
 * @file Frontend-only registry of local directories that the user has opened
 * through the File System Access API.
 *
 * Directory handles are persisted in IndexedDB so that a folder opened once can
 * be reconnected on later visits (Chrome requires a user gesture to re-grant
 * read permission unless the user chose "Allow on every visit").
 *
 * Reads for a folder that is not connected yet wait (until aborted) rather than
 * fail, so that a shared link referencing `folder://<name>/...` starts loading
 * as soon as the recipient connects the folder.
 */

import { NullarySignal } from "#src/util/signal.js";

type PermissionMode = "read" | "readwrite";

interface FileSystemHandlePermissionMethods {
  queryPermission?(descriptor: {
    mode?: PermissionMode;
  }): Promise<PermissionState>;
  requestPermission?(descriptor: {
    mode?: PermissionMode;
  }): Promise<PermissionState>;
}

interface DirectoryPickerOptions {
  id?: string;
  mode?: PermissionMode;
}

type ShowDirectoryPicker = (
  options?: DirectoryPickerOptions,
) => Promise<FileSystemDirectoryHandle>;

function getShowDirectoryPicker(): ShowDirectoryPicker | undefined {
  if (typeof window === "undefined") return undefined;
  const picker = (window as unknown as { showDirectoryPicker?: unknown })
    .showDirectoryPicker;
  return typeof picker === "function"
    ? (picker.bind(window) as ShowDirectoryPicker)
    : undefined;
}

export function isFolderPickerSupported(): boolean {
  return getShowDirectoryPicker() !== undefined;
}

// The TypeScript configuration does not include `dom.asynciterable`.
export function iterateDirectory(
  handle: FileSystemDirectoryHandle,
): AsyncIterable<FileSystemHandle> {
  return (
    handle as unknown as { values(): AsyncIterable<FileSystemHandle> }
  ).values();
}

async function queryReadPermission(
  handle: FileSystemHandle,
): Promise<PermissionState> {
  const { queryPermission } =
    handle as unknown as FileSystemHandlePermissionMethods;
  if (queryPermission === undefined) return "granted";
  return queryPermission.call(handle, { mode: "read" });
}

async function requestReadPermission(
  handle: FileSystemHandle,
): Promise<PermissionState> {
  const { requestPermission } =
    handle as unknown as FileSystemHandlePermissionMethods;
  if (requestPermission === undefined) return "granted";
  return requestPermission.call(handle, { mode: "read" });
}

// Errors from `getFileHandle`/`getDirectoryHandle` that mean "no such entry".
export function isMissingEntryError(e: unknown) {
  if (e instanceof TypeError) return true; // Invalid name
  return (
    e instanceof DOMException &&
    (e.name === "NotFoundError" || e.name === "TypeMismatchError")
  );
}

const DB_NAME = "neuroglancer-local-folders";
const DB_STORE = "folders";

interface PersistedFolder {
  name: string;
  handle: FileSystemDirectoryHandle;
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

let dbPromise: Promise<IDBDatabase> | undefined;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise === undefined) {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(DB_STORE, { keyPath: "name" });
    };
    dbPromise = idbRequest(request);
  }
  return dbPromise;
}

async function withStore<T>(
  mode: IDBTransactionMode,
  callback: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  if (typeof indexedDB === "undefined") return undefined;
  const db = await openDb();
  return idbRequest(
    callback(db.transaction(DB_STORE, mode).objectStore(DB_STORE)),
  );
}

export type FolderState = "connected" | "disconnected";

export interface FolderInfo {
  name: string;
  state: FolderState;
}

export class LocalFolderRegistry {
  private connected = new Map<string, FileSystemDirectoryHandle>();
  // All known folders, including ones restored from IndexedDB that still need
  // permission to be re-granted.
  private known = new Map<string, FileSystemDirectoryHandle>();
  private waiters = new Map<string, Set<() => void>>();
  // Cache of resolved subdirectory handles, keyed by root name then path.
  private directoryCache = new Map<
    string,
    Map<string, Promise<FileSystemDirectoryHandle | undefined>>
  >();
  private persistedLoaded: Promise<void>;

  /** Dispatched whenever the set of connected, known or requested folders changes. */
  readonly changed = new NullarySignal();

  constructor() {
    this.persistedLoaded = this.loadPersisted();
  }

  private async loadPersisted() {
    // IndexedDB is unavailable in some contexts (e.g. Node-based tests).
    if (typeof indexedDB === "undefined") return;
    try {
      const entries =
        (await withStore<PersistedFolder[]>("readonly", (store) =>
          store.getAll(),
        )) ?? [];
      for (const { name, handle } of entries) {
        if (!this.known.has(name)) this.known.set(name, handle);
      }
      await Promise.all(
        entries.map(async ({ name, handle }) => {
          if (this.connected.has(name)) return;
          // Chrome retains the grant when the user chose "Allow on every visit".
          if ((await queryReadPermission(handle)) === "granted") {
            this.connect(name, handle, /*persist=*/ false);
          }
        }),
      );
    } catch (e) {
      console.warn("Failed to restore previously opened local folders", e);
    }
    this.changed.dispatch();
  }

  /** Folder names referenced by data sources that are waiting to be connected. */
  get requestedNames(): string[] {
    return Array.from(this.waiters.keys()).filter(
      (name) => !this.connected.has(name),
    );
  }

  get folders(): FolderInfo[] {
    return Array.from(this.known.keys())
      .sort()
      .map((name) => ({
        name,
        state: this.connected.has(name) ? "connected" : "disconnected",
      }));
  }

  isConnected(name: string) {
    return this.connected.has(name);
  }

  isKnown(name: string) {
    return this.known.has(name);
  }

  /**
   * Prompts the user to choose a directory. Must be called from a user gesture.
   *
   * @param rootName If specified, the chosen directory is connected under this
   *     name (used to satisfy a `folder://<rootName>/` URL from a shared link).
   * @returns The name under which the directory was connected, or `undefined`
   *     if the user cancelled.
   */
  async pickFolder(rootName?: string): Promise<string | undefined> {
    const showDirectoryPicker = getShowDirectoryPicker();
    if (showDirectoryPicker === undefined) {
      throw new Error(
        "This browser cannot open local folders. Use a Chromium-based browser such as Chrome or Edge.",
      );
    }
    let handle: FileSystemDirectoryHandle;
    try {
      handle = await showDirectoryPicker({
        id: "neuroglancer-folder",
        mode: "read",
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        return undefined;
      }
      throw e;
    }
    let name = rootName;
    if (name === undefined) {
      for (const [existingName, existingHandle] of this.known) {
        if (await existingHandle.isSameEntry(handle)) {
          name = existingName;
          break;
        }
      }
    }
    name ??= this.makeUniqueName(handle.name);
    this.connect(name, handle, /*persist=*/ true);
    return name;
  }

  /**
   * Re-grants permission for a folder restored from a previous visit. Must be
   * called from a user gesture.
   */
  async reconnect(name: string): Promise<boolean> {
    const handle = this.known.get(name);
    if (handle === undefined) return false;
    if ((await requestReadPermission(handle)) !== "granted") return false;
    this.connect(name, handle, /*persist=*/ false);
    return true;
  }

  /** Connects a directory handle obtained some other way (e.g. drag and drop). */
  addHandle(handle: FileSystemDirectoryHandle, rootName?: string): string {
    const name = rootName ?? this.makeUniqueName(handle.name);
    this.connect(name, handle, /*persist=*/ true);
    return name;
  }

  forget(name: string) {
    this.connected.delete(name);
    this.known.delete(name);
    this.directoryCache.delete(name);
    withStore("readwrite", (store) => store.delete(name)).catch((e) =>
      console.warn(`Failed to forget local folder ${JSON.stringify(name)}`, e),
    );
    this.changed.dispatch();
  }

  private makeUniqueName(baseName: string) {
    const base = baseName.replace(/\//g, "_") || "folder";
    if (!this.known.has(base)) return base;
    for (let i = 2; ; ++i) {
      const name = `${base}-${i}`;
      if (!this.known.has(name)) return name;
    }
  }

  private connect(
    name: string,
    handle: FileSystemDirectoryHandle,
    persist: boolean,
  ) {
    this.connected.set(name, handle);
    this.known.set(name, handle);
    this.directoryCache.delete(name);
    if (persist) {
      withStore("readwrite", (store) => store.put({ name, handle })).catch(
        (e) =>
          console.warn(
            `Failed to remember local folder ${JSON.stringify(name)}`,
            e,
          ),
      );
    }
    const waiters = this.waiters.get(name);
    if (waiters !== undefined) {
      this.waiters.delete(name);
      for (const resolve of waiters) resolve();
    }
    this.changed.dispatch();
  }

  /**
   * Returns the root directory handle for `name`, waiting until the user
   * connects it if necessary.
   */
  async getRoot(
    name: string,
    signal?: AbortSignal,
  ): Promise<FileSystemDirectoryHandle> {
    let handle = this.connected.get(name);
    if (handle !== undefined) return handle;
    await this.persistedLoaded;
    handle = this.connected.get(name);
    if (handle !== undefined) return handle;
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      let waiters = this.waiters.get(name);
      const isNew = waiters === undefined;
      if (waiters === undefined) {
        waiters = new Set();
        this.waiters.set(name, waiters);
      }
      const onAbort = () => {
        waiters.delete(done);
        if (waiters.size === 0 && this.waiters.get(name) === waiters) {
          this.waiters.delete(name);
          this.changed.dispatch();
        }
        reject(signal!.reason);
      };
      const done = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      waiters.add(done);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (isNew) this.changed.dispatch();
    });
    return this.connected.get(name)!;
  }

  /**
   * Returns the handle for the subdirectory `path` (relative, `/`-separated,
   * no trailing slash) of root `name`, or `undefined` if it does not exist.
   */
  async getDirectory(
    name: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<FileSystemDirectoryHandle | undefined> {
    // Wait for the root separately for each caller, so that one caller's abort
    // signal never affects the shared (cached) traversal below.
    const root = await this.getRoot(name, signal);
    return this.getSubdirectory(name, root, path);
  }

  private getSubdirectory(
    name: string,
    root: FileSystemDirectoryHandle,
    path: string,
  ): Promise<FileSystemDirectoryHandle | undefined> {
    if (path === "") return Promise.resolve(root);
    let cache = this.directoryCache.get(name);
    if (cache === undefined) {
      cache = new Map();
      this.directoryCache.set(name, cache);
    }
    let promise = cache.get(path);
    if (promise === undefined) {
      const slash = path.lastIndexOf("/");
      const parentPath = slash === -1 ? "" : path.substring(0, slash);
      const baseName = path.substring(slash + 1);
      promise = (async () => {
        const parent = await this.getSubdirectory(name, root, parentPath);
        if (parent === undefined) return undefined;
        try {
          return await parent.getDirectoryHandle(baseName);
        } catch (e) {
          if (isMissingEntryError(e)) return undefined;
          throw e;
        }
      })();
      const curCache = cache;
      // Only cache directories that exist, so that missing directories (and
      // errors) are re-checked on the next access.
      promise.then(
        (handle) => {
          if (handle === undefined) curCache.delete(path);
        },
        () => curCache.delete(path),
      );
      cache.set(path, promise);
    }
    return promise;
  }
}

let registry: LocalFolderRegistry | undefined;

export function getLocalFolderRegistry(): LocalFolderRegistry {
  registry ??= new LocalFolderRegistry();
  return registry;
}
