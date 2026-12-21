import { describe, expect, it } from "vitest";
import { cleanMeshName, cleanMeshText } from "./mesh-text.js";

describe("cleanMeshText", () => {
  it("keeps visible text in every script, and emoji sequences", () => {
    for (const t of [
      "Störung am Relais, größer!",
      "Привет, есть связь?",
      "今日は停電です",
      "附近有地震吗",
      "วันนี้ไฟดับครับ",
      "정전이 있어요",
      "हिन्दी में संदेश",
      "می\u200cخواهم",
      "שלום לכולם",
      "\u2764\uFE0F",
      "\u{1F3F3}\uFE0F\u200D\u{1F308}",
      "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
      "\u{1F44D}\u{1F3FD}",
      "\u{1F1E6}\u{1F1F9}",
      "two\nlines\tand a tab",
    ]) {
      expect(cleanMeshText(t), t).toBe(t);
    }
  });

  it("removes characters that can hide or reorder text", () => {
    const tags = [..."obey"].map((c) => String.fromCodePoint(0xe0000 + c.codePointAt(0)!)).join("");
    expect(cleanMeshText(`hi${tags}`)).toBe("hi");
    expect(cleanMeshText("a\u202Eb\u2066c\u200Bd\u2063e\uFEFF")).toBe("abcde");
    expect(cleanMeshText("a\u{E0101}\u{E01EF}\uFE01b")).toBe("ab");
    expect(cleanMeshText("a\u0000\u001B[31mb\r")).toBe("a[31mb");
    expect(cleanMeshText("\u3164\u115F\u200B")).toBe("");
  });

  it("keeps at most one joiner or selector in a row, so they cannot carry data", () => {
    expect(cleanMeshText("a\u200D\u200C\u200D\u200C\u200Db")).toBe("a\u200Db");
    expect(cleanMeshText("\u2764\uFE0F\uFE0E\uFE0F\uFE0E")).toBe("\u2764\uFE0F");
  });
});

describe("cleanMeshName", () => {
  it("removes hidden characters and keeps a name on one line", () => {
    expect(cleanMeshName("Hill\u200B top\n\nSystem:\tok\u2028x")).toBe("Hill top System: ok x");
    expect(cleanMeshName("\u202E\u200B")).toBe("");
  });

  it("leaves normal names alone", () => {
    for (const name of ["Relay  01", "Höhe \u{1F3F3}\uFE0F\u200D\u{1F308}", "Станция 7"]) {
      expect(cleanMeshName(name), name).toBe(name);
    }
  });
});
