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

import type { SharedKvStoreContextCounterpart } from "#src/kvstore/backend.js";
import type { BaseKvStoreProvider } from "#src/kvstore/context.js";
import {
  FOLDER_KVSTORE_SCHEME,
  formatFolderUrl,
  parseFolderUrlSuffix,
} from "#src/kvstore/folder/common.js";
import type { KvStore } from "#src/kvstore/index.js";
import { ProxyKvStore } from "#src/kvstore/proxy.js";

// Directory handles are held by the frontend, so the backend forwards all
// operations to it.
export class FolderKvStore extends ProxyKvStore implements KvStore {
  constructor(
    sharedKvStoreContext: SharedKvStoreContextCounterpart,
    public rootName: string,
  ) {
    super(sharedKvStoreContext);
  }

  getUrl(key: string) {
    return formatFolderUrl(this.rootName, key);
  }

  get supportsOffsetReads() {
    return true;
  }

  get supportsSuffixReads() {
    return true;
  }
}

export function folderProvider(
  sharedKvStoreContext: SharedKvStoreContextCounterpart,
): BaseKvStoreProvider {
  return {
    scheme: FOLDER_KVSTORE_SCHEME,
    description: "Local folder opened in this browser",
    getKvStore(url) {
      const { rootName, path } = parseFolderUrlSuffix(url.suffix);
      return {
        store: new FolderKvStore(sharedKvStoreContext, rootName),
        path,
      };
    },
  };
}
