import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

function matchesWindowPattern(pattern: string, label: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`).test(label);
}

test("capabilities/default.json covers every window label routed in src/App.tsx", () => {
  const capPath = path.resolve("src-tauri/capabilities/default.json");
  const appPath = path.resolve("src/App.tsx");
  const capability = JSON.parse(fs.readFileSync(capPath, "utf8")) as { windows?: unknown };
  assert.ok(Array.isArray(capability.windows), "capabilities/default.json must declare a windows array");
  const patterns = capability.windows.filter((entry): entry is string => typeof entry === "string");

  const appSource = fs.readFileSync(appPath, "utf8");
  const staticLabels = [...appSource.matchAll(/label\s*===\s*["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(staticLabels.length >= 6, `expected static window routes in src/App.tsx, found: ${staticLabels.join(", ")}`);

  for (const required of ["flyout", "tagpanel", "bulkpanel", "library", "settings", "welcome"]) {
    assert.ok(staticLabels.includes(required), `src/App.tsx should route '${required}'`);
  }

  for (const label of staticLabels) {
    assert.ok(
      patterns.some((pattern) => matchesWindowPattern(pattern, label)),
      `capabilities/default.json does not cover window label '${label}'`,
    );
  }

  for (const dynamicSample of ["note-1", "notepanel-1"]) {
    assert.ok(
      patterns.some((pattern) => matchesWindowPattern(pattern, dynamicSample)),
      `capabilities/default.json does not cover dynamic window label '${dynamicSample}'`,
    );
  }
});
