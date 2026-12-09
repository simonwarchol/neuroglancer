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

import { File as NodeFile } from "node:buffer";
import { describe, expect, test } from "vitest";
import { KvStoreContext } from "#src/kvstore/context.js";
import {
  formatFolderUrl,
  parseFolderUrlSuffix,
} from "#src/kvstore/folder/common.js";
import { folderProvider } from "#src/kvstore/folder/frontend.js";
import { getLocalFolderRegistry } from "#src/kvstore/folder/registry.js";
import {
  getLayerNameForPath,
  getNodeChildren,
  getZarrLayerSource,
  inspectNode,
  joinDirectoryUrl,
} from "#src/ui/dataset_browser_model.js";

type FakeTree = { [name: string]: FakeTree | string | object };

class FakeFileHandle {
  readonly kind = "file";
  constructor(
    public name: string,
    private content: string,
  ) {}
  async getFile() {
    // Use Node's File rather than jsdom's, since the test environment's
    // `Response` (from Node) only accepts Node's Blob implementation.
    return new NodeFile([this.content], this.name);
  }
}

class FakeDirectoryHandle {
  readonly kind = "directory";
  private entries = new Map<string, FakeDirectoryHandle | FakeFileHandle>();

  constructor(
    public name: string,
    tree: FakeTree,
  ) {
    for (const [childName, value] of Object.entries(tree)) {
      let entry: FakeDirectoryHandle | FakeFileHandle;
      if (typeof value === "string") {
        entry = new FakeFileHandle(childName, value);
      } else if (childName.startsWith(".") || childName === "zarr.json") {
        entry = new FakeFileHandle(childName, JSON.stringify(value));
      } else {
        entry = new FakeDirectoryHandle(childName, value as FakeTree);
      }
      this.entries.set(childName, entry);
    }
  }

  private get(name: string, kind: "file" | "directory") {
    const entry = this.entries.get(name);
    if (entry === undefined) throw new DOMException(name, "NotFoundError");
    if (entry.kind !== kind) throw new DOMException(name, "TypeMismatchError");
    return entry;
  }

  async getDirectoryHandle(name: string) {
    return this.get(name, "directory");
  }

  async getFileHandle(name: string) {
    return this.get(name, "file");
  }

  async *values() {
    yield* this.entries.values();
  }

  async isSameEntry(other: unknown) {
    return other === this;
  }
}

const omeImageAttrs = {
  multiscales: [
    {
      version: "0.4",
      axes: [
        { name: "c", type: "channel" },
        { name: "z", type: "space" },
        { name: "y", type: "space" },
        { name: "x", type: "space" },
      ],
      datasets: [{ path: "0" }, { path: "1" }],
    },
  ],
  omero: { channels: [{ label: "DAPI" }, { label: "GFP" }] },
};

const zarray = (shape: number[], dtype = "<u2") => ({
  zarr_format: 2,
  shape,
  chunks: shape,
  dtype,
  compressor: null,
  fill_value: 0,
  order: "C",
  filters: null,
});

const tree: FakeTree = {
  "notes.txt": "hello",
  experiment: {
    "image.ome.zarr": {
      ".zgroup": { zarr_format: 2 },
      ".zattrs": omeImageAttrs,
      "0": { ".zarray": zarray([2, 64, 512, 512]) },
      "1": { ".zarray": zarray([2, 32, 256, 256]) },
      labels: {
        ".zgroup": { zarr_format: 2 },
        ".zattrs": { labels: ["cells"] },
        cells: {
          ".zgroup": { zarr_format: 2 },
          ".zattrs": {
            ...omeImageAttrs,
            omero: undefined,
            "image-label": { version: "0.4" },
          },
          "0": { ".zarray": zarray([1, 64, 512, 512], "<u4") },
        },
      },
    },
    "v3.zarr": {
      "zarr.json": {
        zarr_format: 3,
        node_type: "array",
        shape: [100, 200],
        data_type: "float32",
      },
    },
    raw: { "data.bin": "0123456789" },
  },
};

function makeContext() {
  const kvStoreContext = new KvStoreContext();
  const provider = folderProvider();
  kvStoreContext.baseKvStoreProviders.set(provider.scheme, provider);
  return kvStoreContext;
}

const registry = getLocalFolderRegistry();
const rootName = registry.addHandle(
  new FakeDirectoryHandle(
    "Share",
    tree,
  ) as unknown as FileSystemDirectoryHandle,
);

describe("folder:// URLs", () => {
  test("round trip", () => {
    const url = formatFolderUrl("My Share", "a b/c#d.zarr/");
    expect(url).toBe("folder://My%20Share/a%20b/c%23d.zarr/");
    expect(parseFolderUrlSuffix(url.substring("folder:".length))).toEqual({
      rootName: "My Share",
      path: "a b/c#d.zarr/",
    });
  });

  test("invalid", () => {
    expect(() => parseFolderUrlSuffix("Share/x")).toThrow(/Invalid URL/);
  });
});

describe("FolderKvStore", () => {
  const kvStoreContext = makeContext();
  const root = formatFolderUrl(rootName);

  test("reads whole files and byte ranges", async () => {
    const url = `${root}experiment/raw/data.bin`;
    const whole = await kvStoreContext.read(url, { throwIfMissing: true });
    expect(await whole.response.text()).toBe("0123456789");
    expect(whole.totalSize).toBe(10);

    const range = await kvStoreContext.read(url, {
      byteRange: { offset: 2, length: 3 },
    });
    expect(await range!.response.text()).toBe("234");
    expect(range!.offset).toBe(2);

    const suffix = await kvStoreContext.read(url, {
      byteRange: { suffixLength: 4 },
    });
    expect(await suffix!.response.text()).toBe("6789");
    expect(suffix!.offset).toBe(6);

    expect(await kvStoreContext.stat(url)).toEqual({ totalSize: 10 });
  });

  test("missing files", async () => {
    expect(await kvStoreContext.read(`${root}nope/x`)).toBeUndefined();
    expect(await kvStoreContext.read(`${root}experiment`)).toBeUndefined();
    await expect(
      kvStoreContext.read(`${root}experiment/missing`, {
        throwIfMissing: true,
      }),
    ).rejects.toThrow(/not found/);
  });

  test("lists directories", async () => {
    expect(await kvStoreContext.list(root, { responseKeys: "suffix" })).toEqual(
      { directories: ["experiment"], entries: [{ key: "notes.txt" }] },
    );
    expect(await kvStoreContext.list(`${root}experiment/r`)).toEqual({
      directories: ["experiment/raw"],
      entries: [],
    });
  });
});

describe("dataset browser model", () => {
  const kvStoreContext = makeContext();
  const root = formatFolderUrl(rootName);

  test("plain directory children", async () => {
    const info = await inspectNode(kvStoreContext, root);
    expect(info.kind).toBe("directory");
    expect(await getNodeChildren(kvStoreContext, root, info)).toEqual([
      { name: "experiment" },
    ]);
  });

  test("OME-Zarr image", async () => {
    const url = joinDirectoryUrl(root, "experiment/image.ome.zarr");
    const info = await inspectNode(kvStoreContext, url);
    expect(info).toMatchObject({
      kind: "ome-image",
      zarrVersion: 2,
      details: "2 scales · c,z,y,x · 2 channels",
      layerType: "auto",
    });
    expect(await getNodeChildren(kvStoreContext, url, info)).toEqual([
      { name: "0" },
      { name: "1" },
      { name: "labels", optional: true },
    ]);
    expect(getZarrLayerSource(url, info)).toBe(
      "folder://Share/experiment/image.ome.zarr/|zarr2:",
    );

    const scale = await inspectNode(kvStoreContext, joinDirectoryUrl(url, "0"));
    expect(scale).toMatchObject({
      kind: "zarr-array",
      details: "uint16 · 2×64×512×512",
    });
  });

  test("OME-Zarr labels", async () => {
    const url = joinDirectoryUrl(root, "experiment/image.ome.zarr/labels");
    const info = await inspectNode(kvStoreContext, url);
    expect(info).toMatchObject({ kind: "ome-labels", details: "cells" });
    const cells = await inspectNode(
      kvStoreContext,
      joinDirectoryUrl(url, "cells"),
    );
    expect(cells).toMatchObject({
      kind: "ome-label-image",
      layerType: "segmentation",
    });
  });

  test("zarr v3 array", async () => {
    const url = joinDirectoryUrl(root, "experiment/v3.zarr");
    const info = await inspectNode(kvStoreContext, url);
    expect(info).toMatchObject({
      kind: "zarr-array",
      zarrVersion: 3,
      details: "float32 · 100×200",
    });
    expect(getZarrLayerSource(url, info)).toBe(
      "folder://Share/experiment/v3.zarr/|zarr3:",
    );
  });

  test("layer names", () => {
    expect(getLayerNameForPath("Share/experiment/image.ome.zarr")).toBe(
      "image",
    );
    expect(getLayerNameForPath("Share/image.ome.zarr/0")).toBe("image/0");
    expect(getLayerNameForPath("Share/image.ome.zarr/labels/cells")).toBe(
      "cells",
    );
  });
});
