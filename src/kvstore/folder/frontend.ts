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

// The backend (chunk worker) forwards `folder://` reads to the frontend via the
// proxy RPCs, since directory handles live on the main thread.
import "#src/kvstore/proxy.js";
import type { BaseKvStoreProvider } from "#src/kvstore/context.js";
import {
  FOLDER_KVSTORE_SCHEME,
  formatFolderUrl,
  parseFolderUrlSuffix,
} from "#src/kvstore/folder/common.js";
import type { LocalFolderRegistry } from "#src/kvstore/folder/registry.js";
import {
  getLocalFolderRegistry,
  isMissingEntryError,
  iterateDirectory,
} from "#src/kvstore/folder/registry.js";
import type {
  DriverListOptions,
  DriverReadOptions,
  KvStore,
  ListEntry,
  ListResponse,
  ReadResponse,
  StatOptions,
  StatResponse,
} from "#src/kvstore/index.js";
import {
  KvStoreFileHandle,
  normalizeListResponse,
  NotFoundError,
} from "#src/kvstore/index.js";

export class FolderKvStore implements KvStore {
  constructor(
    public registry: LocalFolderRegistry,
    public rootName: string,
  ) {}

  getUrl(key: string) {
    return formatFolderUrl(this.rootName, key);
  }

  get supportsOffsetReads() {
    return true;
  }

  get supportsSuffixReads() {
    return true;
  }

  private async getFile(
    key: string,
    signal: AbortSignal | undefined,
  ): Promise<File | undefined> {
    if (key === "" || key.endsWith("/")) return undefined;
    const slash = key.lastIndexOf("/");
    const directory = await this.registry.getDirectory(
      this.rootName,
      slash === -1 ? "" : key.substring(0, slash),
      signal,
    );
    if (directory === undefined) return undefined;
    let fileHandle: FileSystemFileHandle;
    try {
      fileHandle = await directory.getFileHandle(key.substring(slash + 1));
    } catch (e) {
      if (isMissingEntryError(e)) return undefined;
      throw e;
    }
    return fileHandle.getFile();
  }

  private missing(key: string, options: { throwIfMissing?: boolean }) {
    if (options.throwIfMissing === true) {
      throw new NotFoundError(new KvStoreFileHandle(this, key));
    }
    return undefined;
  }

  async stat(
    key: string,
    options: StatOptions,
  ): Promise<StatResponse | undefined> {
    const file = await this.getFile(key, options.signal);
    if (file === undefined) return this.missing(key, options);
    return { totalSize: file.size };
  }

  async read(
    key: string,
    options: DriverReadOptions,
  ): Promise<ReadResponse | undefined> {
    const file = await this.getFile(key, options.signal);
    if (file === undefined) return this.missing(key, options);
    const totalSize = file.size;
    const { byteRange } = options;
    let offset: number;
    let length: number;
    if (byteRange === undefined) {
      offset = 0;
      length = totalSize;
    } else if ("suffixLength" in byteRange) {
      length = Math.min(byteRange.suffixLength, totalSize);
      offset = totalSize - length;
    } else {
      offset = Math.min(byteRange.offset, totalSize);
      length = Math.min(byteRange.length, totalSize - offset);
    }
    return {
      response: new Response(file.slice(offset, offset + length)),
      offset,
      length,
      totalSize,
    };
  }

  async list(
    prefix: string,
    options: DriverListOptions,
  ): Promise<ListResponse> {
    const slash = prefix.lastIndexOf("/");
    const directoryPath = slash === -1 ? "" : prefix.substring(0, slash);
    const namePrefix = prefix.substring(slash + 1);
    const directory = await this.registry.getDirectory(
      this.rootName,
      directoryPath,
      options.signal,
    );
    const entries: ListEntry[] = [];
    const directories: string[] = [];
    if (directory !== undefined) {
      const keyPrefix = slash === -1 ? "" : prefix.substring(0, slash + 1);
      for await (const handle of iterateDirectory(directory)) {
        options.signal?.throwIfAborted();
        const { name } = handle;
        if (!name.startsWith(namePrefix)) continue;
        if (handle.kind === "directory") {
          directories.push(keyPrefix + name);
        } else {
          entries.push({ key: keyPrefix + name });
        }
      }
    }
    return normalizeListResponse({ entries, directories });
  }
}

export function folderProvider(): BaseKvStoreProvider {
  return {
    scheme: FOLDER_KVSTORE_SCHEME,
    description: "Local folder opened in this browser",
    getKvStore(url) {
      const { rootName, path } = parseFolderUrlSuffix(url.suffix);
      return {
        store: new FolderKvStore(getLocalFolderRegistry(), rootName),
        path,
      };
    },
    async completeUrl({ url }) {
      // Complete the folder name; paths within the folder are completed
      // generically via `list`.
      const m = (url.suffix ?? "").match(/^\/\/([^/]*)$/);
      if (m === null) return undefined;
      const partial = m[1];
      return {
        offset: 2,
        completions: getLocalFolderRegistry()
          .folders.map(({ name, state }) => ({
            value: encodeURIComponent(name) + "/",
            description:
              state === "connected"
                ? "Connected local folder"
                : "Local folder (needs to be reconnected)",
          }))
          .filter(({ value }) => value.startsWith(partial)),
      };
    },
  };
}
