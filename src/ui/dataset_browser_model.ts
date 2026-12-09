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
 * @file Discovers the structure of a zarr (v2/v3, including OME-Zarr) hierarchy
 * for the dataset browser panel.
 *
 * Node types are determined by reading metadata files directly, which works for
 * every kvstore (including HTTP servers without directory listings). Directory
 * listing is used only to discover the children of plain directories and generic
 * zarr groups; OME-Zarr images, label collections, plates and wells declare
 * their children in their metadata.
 */

import type { KvStoreContext } from "#src/kvstore/context.js";
import {
  kvstoreEnsureDirectoryPipelineUrl,
  pipelineUrlJoin,
} from "#src/kvstore/url.js";

export type DatasetNodeKind =
  | "directory"
  | "zarr-group"
  | "zarr-array"
  | "ome-image"
  | "ome-label-image"
  | "ome-labels"
  | "ome-plate"
  | "ome-well"
  | "ome-collection";

export interface DatasetChildRef {
  // Path relative to the parent, without leading or trailing "/".
  name: string;
  // If true, the child is only shown if it contains zarr metadata.
  optional?: boolean;
}

export interface DatasetNodeInfo {
  kind: DatasetNodeKind;
  zarrVersion?: 2 | 3;
  // Short label for the node type.
  label: string;
  // Additional details, e.g. data type and shape.
  details?: string;
  // Children declared by metadata. If undefined, children are discovered by
  // listing the directory.
  children?: DatasetChildRef[];
  // Children from consolidated metadata, used if listing is not supported.
  consolidatedChildren?: string[];
  // Whether the node can contain children.
  expandable: boolean;
  // Layer type to use when the node is added to the viewer; undefined if the
  // node cannot be opened as a layer.
  layerType?: "auto" | "segmentation";
}

export function joinDirectoryUrl(directoryUrl: string, name: string): string {
  return kvstoreEnsureDirectoryPipelineUrl(pipelineUrlJoin(directoryUrl, name));
}

/** Source URL for adding the zarr node at `directoryUrl` as a layer. */
export function getZarrLayerSource(
  directoryUrl: string,
  info: DatasetNodeInfo,
): string {
  return `${kvstoreEnsureDirectoryPipelineUrl(directoryUrl)}|zarr${info.zarrVersion ?? ""}:`;
}

/** Suggested layer name for a node, e.g. `image` for `.../image.ome.zarr/`. */
export function getLayerNameForPath(path: string): string {
  const parts = path.split("/").filter((x) => x !== "");
  const strip = (s: string) => s.replace(/(\.ome)?\.zarr$/i, "");
  if (parts.length === 0) return "zarr";
  const last = strip(parts[parts.length - 1]);
  // Scale arrays and labels are more recognizable with their parent's name.
  if (parts.length >= 2 && (/^\d+$/.test(last) || /^s\d+$/.test(last))) {
    return `${strip(parts[parts.length - 2])}/${last}`;
  }
  return last;
}

async function readJson(
  kvStoreContext: KvStoreContext,
  url: string,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  try {
    const response = await kvStoreContext.read(url, { signal });
    if (response === undefined) return undefined;
    return await response.response.json();
  } catch (e) {
    if (signal?.aborted) throw e;
    // Treat unreadable or invalid metadata as missing (e.g. servers that
    // return 403 rather than 404 for missing objects).
    return undefined;
  }
}

function isObject(x: unknown): x is Record<string, any> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

const V2_DTYPES: Record<string, string> = {
  b1: "bool",
  u1: "uint8",
  u2: "uint16",
  u4: "uint32",
  u8: "uint64",
  i1: "int8",
  i2: "int16",
  i4: "int32",
  i8: "int64",
  f2: "float16",
  f4: "float32",
  f8: "float64",
};

function formatDataType(dtype: unknown): string | undefined {
  if (typeof dtype !== "string") return undefined;
  const m = dtype.match(/^[<>|=]?([a-z]\d+)$/);
  if (m !== null) return V2_DTYPES[m[1]] ?? dtype;
  return dtype;
}

function formatShape(shape: unknown): string | undefined {
  if (!Array.isArray(shape)) return undefined;
  return shape.join("×");
}

function formatArrayDetails(dtype: unknown, shape: unknown) {
  return [formatDataType(dtype), formatShape(shape)]
    .filter((x) => x !== undefined)
    .join(" · ");
}

function getStringList(x: unknown): string[] {
  if (!Array.isArray(x)) return [];
  return x.filter((s): s is string => typeof s === "string" && s !== "");
}

function getPathList(x: unknown): string[] {
  if (!Array.isArray(x)) return [];
  return getStringList(
    x.map((item) => (isObject(item) ? item.path : undefined)),
  );
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function getImmediateChildren(paths: Iterable<string>): string[] {
  const children = new Set<string>();
  for (const path of paths) {
    const name = path.split("/")[0];
    if (name !== "" && !name.startsWith(".")) children.add(name);
  }
  return Array.from(children).sort();
}

export function classifyGroup(
  attributes: Record<string, any>,
  zarrVersion: 2 | 3,
): DatasetNodeInfo {
  // OME-Zarr 0.5 (zarr v3) nests its metadata under "ome".
  const attrs = isObject(attributes.ome)
    ? { ...attributes, ...attributes.ome }
    : attributes;
  const multiscales = attrs.multiscales;
  if (Array.isArray(multiscales) && isObject(multiscales[0])) {
    const multiscale = multiscales[0];
    const datasets = getPathList(multiscale.datasets);
    const axes = Array.isArray(multiscale.axes)
      ? multiscale.axes.map((a: unknown) =>
          isObject(a) ? String(a.name) : String(a),
        )
      : [];
    const isLabel = attrs["image-label"] !== undefined;
    const details = [plural(datasets.length, "scale")];
    if (axes.length > 0) details.push(axes.join(","));
    const channels = attrs.omero?.channels;
    if (Array.isArray(channels) && channels.length > 1) {
      details.push(plural(channels.length, "channel"));
    }
    return {
      kind: isLabel ? "ome-label-image" : "ome-image",
      zarrVersion,
      label: isLabel ? "OME labels" : "OME image",
      details: details.join(" · "),
      children: [
        ...datasets.map((name) => ({ name })),
        ...(isLabel ? [] : [{ name: "labels", optional: true }]),
      ],
      expandable: true,
      layerType: isLabel ? "segmentation" : "auto",
    };
  }
  if (isObject(attrs.plate)) {
    const { plate } = attrs;
    const wells = getPathList(plate.wells);
    const rows = Array.isArray(plate.rows) ? plate.rows.length : undefined;
    const columns = Array.isArray(plate.columns)
      ? plate.columns.length
      : undefined;
    const details = [plural(wells.length, "well")];
    if (rows !== undefined && columns !== undefined) {
      details.unshift(`${rows}×${columns}`);
    }
    return {
      kind: "ome-plate",
      zarrVersion,
      label: "OME plate",
      details: details.join(" · "),
      children: wells.map((name) => ({ name })),
      expandable: true,
    };
  }
  if (isObject(attrs.well)) {
    const images = getPathList(attrs.well.images);
    return {
      kind: "ome-well",
      zarrVersion,
      label: "OME well",
      details: plural(images.length, "field"),
      children: images.map((name) => ({ name })),
      expandable: true,
    };
  }
  const labels = getStringList(attrs.labels);
  if (labels.length > 0) {
    return {
      kind: "ome-labels",
      zarrVersion,
      label: "OME label set",
      details: labels.join(", "),
      children: labels.map((name) => ({ name })),
      expandable: true,
    };
  }
  if (attrs["bioformats2raw.layout"] !== undefined) {
    return {
      kind: "ome-collection",
      zarrVersion,
      label: "OME series",
      expandable: true,
    };
  }
  return {
    kind: "zarr-group",
    zarrVersion,
    label: "zarr group",
    expandable: true,
  };
}

/** Determines what kind of node, if any, is stored at `directoryUrl`. */
export async function inspectNode(
  kvStoreContext: KvStoreContext,
  directoryUrl: string,
  signal?: AbortSignal,
): Promise<DatasetNodeInfo> {
  const read = (name: string) =>
    readJson(kvStoreContext, pipelineUrlJoin(directoryUrl, name), signal);
  const [zarray, zgroup, zattrs, zarrJson] = await Promise.all([
    read(".zarray"),
    read(".zgroup"),
    read(".zattrs"),
    read("zarr.json"),
  ]);
  if (isObject(zarrJson) && zarrJson.zarr_format === 3) {
    if (zarrJson.node_type === "array") {
      return {
        kind: "zarr-array",
        zarrVersion: 3,
        label: "zarr array",
        details: formatArrayDetails(zarrJson.data_type, zarrJson.shape),
        expandable: false,
        layerType: "auto",
      };
    }
    const info = classifyGroup(
      isObject(zarrJson.attributes) ? zarrJson.attributes : {},
      3,
    );
    const consolidated = zarrJson.consolidated_metadata?.metadata;
    if (isObject(consolidated)) {
      info.consolidatedChildren = getImmediateChildren(
        Object.keys(consolidated),
      );
    }
    return info;
  }
  if (isObject(zarray)) {
    return {
      kind: "zarr-array",
      zarrVersion: 2,
      label: "zarr array",
      details: formatArrayDetails(zarray.dtype, zarray.shape),
      expandable: false,
      layerType: "auto",
    };
  }
  if (isObject(zgroup) || isObject(zattrs)) {
    return classifyGroup(isObject(zattrs) ? zattrs : {}, 2);
  }
  return { kind: "directory", label: "folder", expandable: true };
}

async function readConsolidatedV2Children(
  kvStoreContext: KvStoreContext,
  directoryUrl: string,
  signal: AbortSignal | undefined,
): Promise<string[] | undefined> {
  const zmetadata = await readJson(
    kvStoreContext,
    pipelineUrlJoin(directoryUrl, ".zmetadata"),
    signal,
  );
  if (!isObject(zmetadata) || !isObject(zmetadata.metadata)) return undefined;
  // Keys are of the form "child/.zarray"; top-level keys such as ".zgroup"
  // have no "/" and are skipped.
  return getImmediateChildren(
    Object.keys(zmetadata.metadata).filter((key) => key.includes("/")),
  );
}

/**
 * Returns the children of the node at `directoryUrl`.
 *
 * @throws If the children cannot be determined (e.g. listing not supported).
 */
export async function getNodeChildren(
  kvStoreContext: KvStoreContext,
  directoryUrl: string,
  info: DatasetNodeInfo,
  signal?: AbortSignal,
): Promise<DatasetChildRef[]> {
  if (info.children !== undefined) return info.children;
  try {
    const { directories } = await kvStoreContext.list(directoryUrl, {
      signal,
      responseKeys: "suffix",
    });
    return directories
      .filter((name) => name !== "" && !name.startsWith("."))
      .map((name) => ({ name }));
  } catch (e) {
    if (signal?.aborted) throw e;
    let children = info.consolidatedChildren;
    if (children === undefined && info.zarrVersion === 2) {
      children = await readConsolidatedV2Children(
        kvStoreContext,
        directoryUrl,
        signal,
      );
    }
    if (children !== undefined) return children.map((name) => ({ name }));
    if (info.kind === "ome-collection") {
      return probeNumericChildren(kvStoreContext, directoryUrl, signal);
    }
    throw e;
  }
}

// bioformats2raw collections contain series "0", "1", ...; when listing is
// unavailable, probe for them until one is missing.
async function probeNumericChildren(
  kvStoreContext: KvStoreContext,
  directoryUrl: string,
  signal: AbortSignal | undefined,
): Promise<DatasetChildRef[]> {
  const children: DatasetChildRef[] = [];
  for (let i = 0; i < 1000; ++i) {
    const name = `${i}`;
    const info = await inspectNode(
      kvStoreContext,
      joinDirectoryUrl(directoryUrl, name),
      signal,
    );
    if (info.kind === "directory") break;
    children.push({ name });
  }
  return children;
}
