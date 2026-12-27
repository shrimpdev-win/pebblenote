import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findExcludedApp,
  hasExcludedApp,
  matchExclusionCandidates,
  normalizeExclusionCandidates,
  prepareManualExeInput,
  validateSourceExe,
} from "../src/lib/exclusions.ts";

test("validateSourceExe accepts valid basenames and rejects paths, arguments, and reserved names", () => {
  assert.equal(validateSourceExe("KeePassXC.exe"), "KeePassXC.exe");
  assert.equal(validateSourceExe("  My App.EXE  "), "My App.exe");
  assert.equal(validateSourceExe("1Password.Desktop.exe"), "1Password.Desktop.exe");
  assert.equal(validateSourceExe("AT&T Connect.exe"), "AT&T Connect.exe");
  assert.equal(validateSourceExe("Tom's Notes (x64).EXE"), "Tom's Notes (x64).exe");
  assert.equal(validateSourceExe("My App - Beta.exe"), "My App - Beta.exe");
  assert.equal(validateSourceExe("한글 앱 & 도구 - Tom's (x64).EXE"), "한글 앱 & 도구 - Tom's (x64).exe");
  assert.equal(validateSourceExe("ÜApp.EXE"), "ÜApp.exe");

  for (const invalid of [
    null,
    undefined,
    "",
    "   ",
    ".exe",
    "notepad",
    "C:\\Windows\\notepad.exe",
    "dir/app.exe",
    "../app.exe",
    "app..exe",
    ".hidden.exe",
    "trailing..exe",
    "space .exe",
    "app.exe --flag",
    "a.exe b.exe",
    "app -v.exe",
    "CON.exe",
    "nul.EXE",
    "COM1.exe",
    "LPT9.exe",
    "bad\napp.exe",
    "bad*app.exe",
    "bad?app.exe",
    "bad|app.exe",
    `${"a".repeat(252)}.exe`,
  ]) {
    assert.equal(validateSourceExe(invalid), null, `expected invalid: ${String(invalid)}`);
  }
});

test("prepareManualExeInput supports omitted extension and spaces while rejecting invalid values", () => {
  assert.deepEqual(prepareManualExeInput("   "), { kind: "empty" });
  assert.deepEqual(prepareManualExeInput("KeePassXC"), { kind: "valid", exe: "KeePassXC.exe" });
  assert.deepEqual(prepareManualExeInput("  My Custom App  "), { kind: "valid", exe: "My Custom App.exe" });
  assert.deepEqual(prepareManualExeInput("Editor.EXE"), { kind: "valid", exe: "Editor.exe" });
  assert.deepEqual(prepareManualExeInput("1Password.Desktop"), { kind: "valid", exe: "1Password.Desktop.exe" });
  assert.deepEqual(prepareManualExeInput("AT&T Connect"), { kind: "valid", exe: "AT&T Connect.exe" });
  assert.deepEqual(prepareManualExeInput("Tom's Notes - Beta (x64)"), { kind: "valid", exe: "Tom's Notes - Beta (x64).exe" });
  assert.deepEqual(prepareManualExeInput("한글 앱 - 도우미"), { kind: "valid", exe: "한글 앱 - 도우미.exe" });
  assert.deepEqual(prepareManualExeInput("ÜApp"), { kind: "valid", exe: "ÜApp.exe" });

  for (const bad of [
    "C:\\Program Files\\App\\app.exe",
    "C:\\Program Files\\App\\app",
    "../secret",
    "CON",
    ".exe",
    "app.exe --arg",
    "bad\tname",
  ]) {
    assert.deepEqual(prepareManualExeInput(bad), { kind: "invalid" }, `expected invalid manual input: ${bad}`);
  }
});

test("findExcludedApp and hasExcludedApp match case-insensitively and ignore outer whitespace", () => {
  const list = ["KeePass.exe", " 1Password.exe ", "  ÜApp.EXE  "];
  assert.equal(findExcludedApp(list, "keepass.exe"), "KeePass.exe");
  assert.equal(findExcludedApp(list, "1PASSWORD.EXE"), " 1Password.exe ");
  assert.equal(findExcludedApp(list, "üapp.exe"), "  ÜApp.EXE  ");
  assert.equal(findExcludedApp(list, "Slack.exe"), null);
  assert.equal(hasExcludedApp(list, "KEEPASS.EXE"), true);
  assert.equal(hasExcludedApp(list, "üapp.exe"), true);
  assert.equal(hasExcludedApp(list, "Other.exe"), false);
});

test("normalizeExclusionCandidates and matchExclusionCandidates validate once, reuse objects, and match case-insensitively", () => {
  const raw = [
    { exe: "Code.exe", name: "Visual Studio Code" },
    { exe: "code.EXE", name: "Duplicate Code" },
    { exe: "C:\\Windows\\bad.exe", name: "Bad Path" },
    { exe: "slack.exe", name: "   " },
    { exe: "KeePassXC.exe", name: "KeePassXC\nPassword\tManager" },
    { exe: "ÜApp.EXE", name: "ÜApp Vault" },
  ];

  const normalized = normalizeExclusionCandidates(raw);
  assert.deepEqual(normalized, [
    { exe: "Code.exe", name: "Visual Studio Code" },
    { exe: "slack.exe", name: "slack" },
    { exe: "KeePassXC.exe", name: "KeePassXC Password Manager" },
    { exe: "ÜApp.exe", name: "ÜApp Vault" },
  ]);

  assert.equal(matchExclusionCandidates(normalized, ""), normalized);
  assert.equal(matchExclusionCandidates(normalized, "   "), normalized);

  const byName = matchExclusionCandidates(normalized, "VISUAL");
  assert.equal(byName.length, 1);
  assert.equal(byName[0], normalized[0]);

  const byExe = matchExclusionCandidates(normalized, "KEEPASSXC.EXE");
  assert.equal(byExe.length, 1);
  assert.equal(byExe[0], normalized[2]);

  const byUnicode = matchExclusionCandidates(normalized, "üapp");
  assert.equal(byUnicode.length, 1);
  assert.equal(byUnicode[0], normalized[3]);

  assert.deepEqual(matchExclusionCandidates(normalized, "nomatch"), []);
});
