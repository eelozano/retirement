// @ts-expect-error no Node types here, and vitest hands a `.css` import back empty
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const css: string = readFileSync("src/App.css", "utf8");

// Without this rule a saved report can start part way down page 1 and lose the
// end of the year-by-year table, with the save reporting success (#337). It only
// shows in the real app, at some window widths and with some plans, so nothing
// else here would notice it gone.
test("the printed document cannot scroll", () => {
  const print = css.slice(css.indexOf("@media print"));
  expect(print).toMatch(/^ {2}html \{\s*overflow: hidden;\s*\}/m);
});
