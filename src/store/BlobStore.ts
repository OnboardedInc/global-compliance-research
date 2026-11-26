// Content-addressed storage for raw snapshot bytes and normalized documents
// (GCL-ING-01, GCL-ING-03). The address is the SHA-256 of the bytes, so the
// same content is stored once and can never be silently changed.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { sha256 } from "../domain/ids.ts";

export interface BlobStore {
  put(bytes: Uint8Array | string): string;
  get(hash: string): Uint8Array | undefined;
  has(hash: string): boolean;
}

export class FsBlobStore implements BlobStore {
  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true });
  }
  private path(hash: string) {
    return join(this.root, hash.slice(0, 2), hash.slice(2, 4), hash);
  }
  put(bytes: Uint8Array | string): string {
    const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
    const hash = sha256(data);
    const p = this.path(hash);
    if (!existsSync(p)) {
      mkdirSync(join(this.root, hash.slice(0, 2), hash.slice(2, 4)), { recursive: true });
      writeFileSync(p, data, { flag: "wx" });
    }
    return hash;
  }
  get(hash: string): Uint8Array | undefined {
    const p = this.path(hash);
    if (!existsSync(p)) return undefined;
    const data = readFileSync(p);
    if (sha256(data) !== hash) throw new Error(`Blob ${hash} is corrupt: content does not match its address`);
    return data;
  }
  has(hash: string) {
    return existsSync(this.path(hash));
  }
}

export class MemoryBlobStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  put(bytes: Uint8Array | string): string {
    const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
    const hash = sha256(data);
    if (!this.blobs.has(hash)) this.blobs.set(hash, data);
    return hash;
  }
  get(hash: string) {
    return this.blobs.get(hash);
  }
  has(hash: string) {
    return this.blobs.has(hash);
  }
}

export const blobText = (store: BlobStore, hash: string): string | undefined => {
  const b = store.get(hash);
  return b ? Buffer.from(b).toString("utf8") : undefined;
};
