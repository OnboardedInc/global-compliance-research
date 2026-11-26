// Stable identifiers. Every id is a typed prefix plus a ULID, so ids sort by
// creation time and say what they name ("req_01J...", "snap_01J...").

import { createHash, randomBytes } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export type IdPrefix =
  | "req"
  | "src"
  | "snap"
  | "chk"
  | "chg"
  | "run"
  | "rev"
  | "rvr"
  | "aud"
  | "fct"
  | "esc"
  | "lbl"
  | "prop";

let lastTime = -1;
let lastRandom: number[] = [];

/** A monotonic ULID: time-ordered, and strictly increasing within one millisecond. */
export const ulid = (now: number = Date.now()): string => {
  let time = now;
  let rand: number[];
  if (time <= lastTime) {
    time = lastTime;
    rand = [...lastRandom];
    for (let i = rand.length - 1; i >= 0; i--) {
      if (rand[i]! < 31) {
        rand[i] = rand[i]! + 1;
        break;
      }
      rand[i] = 0;
    }
  } else {
    const bytes = randomBytes(16);
    rand = Array.from({ length: 16 }, (_, i) => bytes[i]! % 32);
  }
  lastTime = time;
  lastRandom = rand;
  let timePart = "";
  for (let i = 9; i >= 0; i--) {
    timePart = CROCKFORD[time % 32]! + timePart;
    time = Math.floor(time / 32);
  }
  return timePart + rand.map((n) => CROCKFORD[n]).join("");
};

export const newId = <P extends IdPrefix>(prefix: P, now?: number): `${P}_${string}` =>
  `${prefix}_${ulid(now)}`;

export const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

/** Canonical JSON: object keys sorted, so equal values always hash equally. */
export const canonicalJson = (value: unknown): string =>
  JSON.stringify(sortKeys(value));

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
};

export const hashJson = (value: unknown): string => sha256(canonicalJson(value));
