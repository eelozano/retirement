import { describe, expect, it } from "vitest";
import { CSV_BOM, csvCell, csvFile } from "./csv";

describe("csvCell", () => {
  it("leaves plain text as it is", () => {
    expect(csvCell("Alex 403(b)")).toBe("Alex 403(b)");
    expect(csvCell("Alex · Sam")).toBe("Alex · Sam");
  });

  it("quotes a field with a comma, a quote or a line break, doubling inner quotes", () => {
    expect(csvCell("Taxable, Alex")).toBe('"Taxable, Alex"');
    expect(csvCell('Say "hi"')).toBe('"Say ""hi"""');
    expect(csvCell("line one\nline two")).toBe('"line one\nline two"');
    expect(csvCell("a\r\nb")).toBe('"a\r\nb"');
  });
});

describe("csvFile", () => {
  it("starts with the UTF-8 byte-order mark, then the lines joined by the line ending", () => {
    expect(csvFile(["a", "b"], { eol: "\r\n", trailingNewline: false })).toBe(
      `${CSV_BOM}a\r\nb`,
    );
  });

  it("ends with one more line ending when asked to", () => {
    expect(csvFile(["a", "b"], { eol: "\n", trailingNewline: true })).toBe(
      `${CSV_BOM}a\nb\n`,
    );
  });
});
