import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  checkUpdate,
  currentVersion,
  evaluateRelease,
  UPDATE_ENDPOINT,
  UPDATE_MAX_BYTES,
  UPDATE_PAGE_URL,
  UPDATE_SLUG,
  UPDATE_TIMEOUT_MS,
} from "../src/lib/update.ts";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function withFetchMock(
  fn: typeof fetch,
  run: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = fn;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

test("manifest version and fixed HTTPS endpoints match product contract", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const tauriConf = JSON.parse(fs.readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const csp: string = tauriConf.app.security.csp;
  const connectDirective = csp.split(";").map((part) => part.trim()).find((part) => part.startsWith("connect-src "));
  assert.equal(connectDirective, `connect-src 'self' ipc: http://ipc.localhost ${UPDATE_ENDPOINT}`);
  assert.equal(currentVersion, pkg.version);
  assert.equal(UPDATE_SLUG, "pebblenote");
  assert.equal(UPDATE_ENDPOINT, "https://shrimpdev.win/api/version/pebblenote");
  assert.equal(UPDATE_PAGE_URL, "https://shrimpdev.win/ko/programs/pebblenote/");
  assert.equal(UPDATE_TIMEOUT_MS, 8_000);
  assert.equal(UPDATE_MAX_BYTES, 16 * 1024);
});

test("evaluateRelease compares stable numeric SemVer parts and ignores server URLs", () => {
  const result = evaluateRelease("1.9.0", {
    slug: UPDATE_SLUG,
    version: "1.10.0",
    url: "https://evil.example/download.exe",
    pageUrl: "https://evil.example/page",
  });
  assert.deepEqual(result, { state: "available", version: "1.10.0" });
  assert.deepEqual(Object.keys(result).sort(), ["state", "version"]);

  assert.deepEqual(evaluateRelease("0.4.0", { slug: UPDATE_SLUG, version: "0.4.1" }), { state: "available", version: "0.4.1" });
  assert.deepEqual(evaluateRelease("0.4.0", { slug: UPDATE_SLUG, version: "1.0.0" }), { state: "available", version: "1.0.0" });

  for (const version of ["1.10.0", "1.9.9", "0.99.99", "0.4.0"]) {
    assert.deepEqual(evaluateRelease("1.10.0", { slug: UPDATE_SLUG, version }), { state: "current" });
  }
});

test("evaluateRelease rejects prereleases, malformed versions, wrong slugs, and non-objects", () => {
  for (const bad of [
    null,
    undefined,
    "1.0.0",
    [],
    {},
    { slug: "other", version: "99.0.0" },
    { slug: UPDATE_SLUG },
    { slug: UPDATE_SLUG, version: "99.0.0-alpha.1" },
    { slug: UPDATE_SLUG, version: "99.0.0-rc.1" },
    { slug: UPDATE_SLUG, version: "99.0.0+build.1" },
    { slug: UPDATE_SLUG, version: "99.0" },
    { slug: UPDATE_SLUG, version: "99.0.0.0" },
    { slug: UPDATE_SLUG, version: "99.00.0" },
    { slug: UPDATE_SLUG, version: "01.0.0" },
    { slug: UPDATE_SLUG, version: "99.0.0\n" },
    { slug: UPDATE_SLUG, version: 99 },
    { slug: UPDATE_SLUG, version: null },
  ]) {
    assert.throws(() => evaluateRelease("0.4.0", bad));
  }
});

test("checkUpdate deduplicates concurrent clicks, sends hardened fetch options, and retries after offline failure", async () => {
  const calls: { url: unknown; init: RequestInit | undefined }[] = [];
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  await withFetchMock((async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    calls.push({ url, init });
    if (calls.length === 1) {
      await gate;
      throw new TypeError("offline");
    }
    return new Response(JSON.stringify({ slug: UPDATE_SLUG, version: "99.0.0", url: "https://evil.example/" }), {
      status: 200,
      headers: JSON_HEADERS,
    });
  }) as typeof fetch, async () => {
    const first = checkUpdate();
    const duplicate = checkUpdate();
    assert.equal(duplicate, first, "concurrent clicks share one in-flight request");
    assert.equal(calls.length, 1);

    releaseFirst();
    assert.deepEqual(await first, { state: "failed" });
    assert.equal(calls.length, 1);

    // Retry after failure starts a fresh request and succeeds.
    assert.deepEqual(await checkUpdate(), { state: "available", version: "99.0.0" });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, UPDATE_ENDPOINT);
    assert.equal(calls[1].init?.method, "GET");
    assert.equal(calls[1].init?.redirect, "error");
    assert.equal(calls[1].init?.credentials, "omit");
    assert.equal(calls[1].init?.cache, "no-store");
    assert.equal(calls[1].init?.referrerPolicy, "no-referrer");
    assert.ok(calls[1].init?.signal instanceof AbortSignal);
  });
});

test("checkUpdate returns current on same or older stable versions and enforces the exact 16 KiB limit", async () => {
  const sameBody = JSON.stringify({ slug: UPDATE_SLUG, version: currentVersion });
  const exactLimitBody = sameBody + " ".repeat(UPDATE_MAX_BYTES - Buffer.byteLength(sameBody));
  assert.equal(Buffer.byteLength(exactLimitBody), UPDATE_MAX_BYTES);

  await withFetchMock((async () => new Response(exactLimitBody, { status: 200, headers: JSON_HEADERS })) as typeof fetch, async () => {
    assert.deepEqual(await checkUpdate(), { state: "current" });
  });

  const olderBody = JSON.stringify({ slug: UPDATE_SLUG, version: "0.3.9" });
  await withFetchMock((async () => new Response(olderBody, { status: 200, headers: JSON_HEADERS })) as typeof fetch, async () => {
    assert.deepEqual(await checkUpdate(), { state: "current" });
  });

  const overLimitBody = sameBody + " ".repeat(UPDATE_MAX_BYTES - Buffer.byteLength(sameBody) + 1);
  assert.equal(Buffer.byteLength(overLimitBody), UPDATE_MAX_BYTES + 1);
  await withFetchMock((async () => new Response(overLimitBody, { status: 200, headers: JSON_HEADERS })) as typeof fetch, async () => {
    assert.deepEqual(await checkUpdate(), { state: "failed" });
  });
});

test("checkUpdate fails closed on HTTP errors, redirects, wrong content-type, invalid UTF-8, oversized header, prerelease, and malformed JSON", async () => {
  const valid = JSON.stringify({ slug: UPDATE_SLUG, version: "99.0.0" });
  const redirected = new Response(valid, { status: 200, headers: JSON_HEADERS });
  Object.defineProperty(redirected, "redirected", { value: true });

  const invalidUtf8 = new Response(new Uint8Array([0xff, 0xfe, 0xfd]), { status: 200, headers: JSON_HEADERS });

  const responses: (() => Promise<Response>)[] = [
    async () => { throw new TypeError("Failed to fetch (redirect error)"); },
    async () => redirected,
    async () => new Response("{", { status: 200, headers: JSON_HEADERS }),
    async () => new Response(valid, { status: 503, headers: JSON_HEADERS }),
    async () => new Response(valid, { status: 404, headers: JSON_HEADERS }),
    async () => new Response(valid, { status: 200, headers: { "content-type": "text/plain" } }),
    async () => new Response(valid, { status: 200 }),
    async () => new Response(valid, { status: 200, headers: { ...JSON_HEADERS, "content-length": String(UPDATE_MAX_BYTES + 1) } }),
    async () => new Response(valid, { status: 200, headers: { ...JSON_HEADERS, "content-length": "not-a-number" } }),
    async () => invalidUtf8,
    async () => new Response(JSON.stringify({ slug: "wrong-slug", version: "99.0.0" }), { status: 200, headers: JSON_HEADERS }),
    async () => new Response(JSON.stringify({ slug: UPDATE_SLUG, version: "99.0.0-beta.1" }), { status: 200, headers: JSON_HEADERS }),
  ];

  for (const responder of responses) {
    await withFetchMock((() => responder()) as unknown as typeof fetch, async () => {
      assert.deepEqual(await checkUpdate(), { state: "failed" });
    });
  }
});

test("checkUpdate aborts and fails when the 8-second timeout elapses", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let observedSignal: AbortSignal | undefined;

  await withFetchMock(((_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    observedSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      observedSignal?.addEventListener("abort", () => reject(observedSignal?.reason ?? new Error("aborted")), { once: true });
    });
  }) as typeof fetch, async () => {
    const pending = checkUpdate();
    t.mock.timers.tick(UPDATE_TIMEOUT_MS - 1);
    assert.equal(observedSignal?.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(observedSignal?.aborted, true);
    assert.deepEqual(await pending, { state: "failed" });
  });
});
