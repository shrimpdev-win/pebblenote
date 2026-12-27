import pkg from "../../package.json" with { type: "json" };

export const currentVersion: string = pkg.version;
export const UPDATE_SLUG = "pebblenote";
export const UPDATE_ENDPOINT = `https://shrimpdev.win/api/version/${UPDATE_SLUG}`;
export const UPDATE_PAGE_URL = "https://shrimpdev.win/ko/programs/pebblenote/";
export const UPDATE_TIMEOUT_MS = 8_000;
export const UPDATE_MAX_BYTES = 16 * 1024;

export type UpdateResult =
  | { state: "current" }
  | { state: "available"; version: string; date?: string }
  | { state: "failed" };

const STABLE_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

// The public feed is stable-only. Reject prereleases/build metadata and never use server URLs.
function parseStableSemver(value: unknown): [number, number, number] {
  if (typeof value !== "string" || !STABLE_SEMVER.test(value)) {
    throw new Error("Invalid release version");
  }
  const parts = value.split(".").map(Number);
  if (parts.length !== 3 || !parts.every(Number.isSafeInteger)) {
    throw new Error("Invalid version component");
  }
  return [parts[0], parts[1], parts[2]];
}

export function evaluateRelease(installed: string, feed: unknown): UpdateResult {
  if (!feed || typeof feed !== "object" || Array.isArray(feed)) {
    throw new Error("Unexpected release feed");
  }
  const record = feed as Record<string, unknown>;
  if (
    !Object.prototype.hasOwnProperty.call(record, "slug") ||
    record.slug !== UPDATE_SLUG ||
    !Object.prototype.hasOwnProperty.call(record, "version") ||
    typeof record.version !== "string"
  ) {
    throw new Error("Unexpected release feed");
  }
  const remote = parseStableSemver(record.version);
  const local = parseStableSemver(installed);
  for (let i = 0; i < 3; i++) {
    if (remote[i] > local[i]) return { state: "available", version: record.version };
    if (remote[i] < local[i]) break;
  }
  return { state: "current" };
}

function exceedsContentLength(header: string | null): boolean {
  if (header === null) return false;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return true;
  const length = Number(trimmed);
  return !Number.isSafeInteger(length) || length > UPDATE_MAX_BYTES;
}

async function request(): Promise<UpdateResult> {
  if (!UPDATE_ENDPOINT.startsWith("https://")) {
    return { state: "failed" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPDATE_TIMEOUT_MS);
  try {
    const response = await fetch(UPDATE_ENDPOINT, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
    });
    if (
      !response.ok ||
      response.redirected ||
      !response.body ||
      exceedsContentLength(response.headers.get("content-length")) ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    ) {
      return { state: "failed" };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > UPDATE_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return { state: "failed" };
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    const feed = JSON.parse(text);
    const result = evaluateRelease(currentVersion, feed);
    if (result.state === "available" && typeof feed.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(feed.date)) {
      result.date = feed.date;
    }
    return result;
  } catch {
    return { state: "failed" };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

let inFlight: Promise<UpdateResult> | undefined;

export function checkUpdate(): Promise<UpdateResult> {
  return (inFlight ??= request().finally(() => {
    inFlight = undefined;
  }));
}
