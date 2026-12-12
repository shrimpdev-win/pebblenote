import { test } from "node:test";
import assert from "node:assert/strict";
import { contrastRatio, contrastText, cssRgbHex, ensureContrast, mixColor, normalizeHex, noteColorStyle, notePaper } from "../src/lib/colors.ts";

test("existing RGB document colors have an opaque picker preview without accepting arbitrary CSS", () => {
  assert.equal(cssRgbHex("rgb(18, 52, 86)"), "#123456");
  assert.equal(cssRgbHex("rgba(18, 52, 86, 0.5)"), "#123456");
  assert.equal(cssRgbHex("rgb(18 52 86 / 1)"), "#123456");
  assert.equal(cssRgbHex("#abc"), "#AABBCC");
  assert.equal(cssRgbHex("rgb(1,2,3) garbage"), null);
  assert.equal(cssRgbHex("var(--text)"), null);
});

test("custom colors normalize RGB input and reject CSS expressions or alpha", () => {
  assert.equal(normalizeHex(" #abc "), "#AABBCC");
  assert.equal(normalizeHex("12aB90"), "#12AB90");
  for (const bad of ["", "red", "var(--red)", "#1234", "#12345678", "url(x)", "#１２３４５６", "#gggggg"]) {
    assert.equal(normalizeHex(bad), null);
  }
  assert.equal(notePaper("yellow"), "var(--note-yellow)");
  assert.equal(notePaper("#ABCDEF"), "#ABCDEF");
  assert.equal(notePaper("var(--evil)"), "var(--note-yellow)");
});

test("custom note colors remain exact and adapt text without changing preset styles", () => {
  assert.equal(contrastText("#000000"), "#FFFFFF");
  assert.equal(contrastText("#FFFFFF"), "#000000");
  assert.equal(contrastText("#0000FF"), "#FFFFFF");
  assert.equal(contrastText("#FFFF00"), "#000000");
  assert.equal(mixColor("#000000", "#FFFFFF", 0.5), "#808080");
  assert.deepEqual(noteColorStyle("blue"), { "--note-bg": "var(--note-blue)", "--note-bar": "var(--note-blue-bar)" });
  const style = noteColorStyle("#000000") as Record<string, string>;
  assert.equal(style["--note-bg"], "#000000");
  assert.equal(style["--note-text"], "#FFFFFF");
  assert.equal(style.opacity, undefined);
  assert.equal((noteColorStyle("#031523") as Record<string, string>)["--note-title-hover"], "#21313D");
  assert.equal(style["--note-title-hover"], "#1F1F1F");
  assert.equal((noteColorStyle("#FFFFFF") as Record<string, string>)["--note-title-hover"], "#E0E0E0");
});

test("automatic text keeps AA contrast across grayscale boundaries and saturated paper", () => {
  const papers = ["#FF0000", "#00FF00", "#0000FF", "#FF00FF", "#00FFFF", "#FFFF00"];
  for (let level = 0; level <= 255; level++) papers.push(`#${level.toString(16).padStart(2, "0").repeat(3)}`);
  for (const paper of papers) {
    const ink = contrastText(paper);
    const muted = ensureContrast(mixColor(paper, ink, 0.78), paper);
    assert.ok(contrastRatio(muted, paper) >= 4.5, `${paper}: ${muted}`);
    for (const danger of ["#B42318", "#FF9B96"]) assert.ok(contrastRatio(ensureContrast(danger, paper), paper) >= 4.5);
    const style = noteColorStyle(paper) as Record<string, string>;
    assert.equal(style["--note-bg"], paper.toUpperCase());
    for (const surface of ["--note-hover", "--note-active", "--note-code-bg", "--note-title-hover"]) {
      assert.ok(contrastRatio(style["--note-muted"], style[surface]) >= 4.5, `${paper}: ${surface}`);
    }
  }
  assert.equal(ensureContrast("#B42318", "#FFFFFF"), "#B42318");
});
