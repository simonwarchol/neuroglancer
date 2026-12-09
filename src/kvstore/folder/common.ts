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
 * @file Shared (frontend and backend) helpers for the `folder://` kvstore,
 * which reads from a local directory that the user has opened through the
 * browser's File System Access API (`showDirectoryPicker`).
 *
 * URL syntax: `folder://<root-name>/<path>`, where `<root-name>` identifies a
 * directory the user has connected in this browser (normally the directory's
 * own name). Because the root is identified by name, a viewer state that uses
 * `folder://` URLs can be shared with anyone who has access to the same
 * directory (e.g. on a shared file server): when they open the link they are
 * prompted to connect the directory with that name.
 */

import { encodePathForUrl } from "#src/kvstore/url.js";

export const FOLDER_KVSTORE_SCHEME = "folder";

export interface ParsedFolderUrl {
  rootName: string;
  path: string;
}

export function parseFolderUrlSuffix(
  suffix: string | undefined,
): ParsedFolderUrl {
  const m = (suffix ?? "").match(/^\/\/([^/?#]+)(\/[^?#]*)?$/);
  if (m === null) {
    throw new Error(
      `Invalid URL, expected \`${FOLDER_KVSTORE_SCHEME}://<folder-name>/<path>\``,
    );
  }
  const [, rootName, path] = m;
  return {
    rootName: decodeURIComponent(rootName),
    path: decodeURIComponent((path ?? "").substring(1)),
  };
}

export function formatFolderUrl(rootName: string, path: string = ""): string {
  return `${FOLDER_KVSTORE_SCHEME}://${encodeURIComponent(rootName)}/${encodePathForUrl(path)}`;
}
