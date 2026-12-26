// @ts-expect-error no Node types here
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const rust: string = readFileSync("src-tauri/src/lib.rs", "utf8");
const api: string = readFileSync("src/lib/api.ts", "utf8");

// Command names are strings on both sides, so one renamed in Rust, or added to
// `api.ts` and never registered, only fails when someone clicks the button.
// This compares the names only. A renamed or missing *argument* still passes:
// check the `#[tauri::command]` signature against its wrapper by hand.
test("api.ts invokes exactly the commands the app registers", () => {
  const list = rust
    .replace(/\/\/.*$/gm, "")
    .match(/generate_handler!\s*\[([^\]]*)\]/)?.[1];
  const registered = (list ?? "")
    .split(",")
    .map((path) => path.trim().split("::").pop())
    .filter(Boolean);

  const invoked = [...api.matchAll(/\binvoke(?:<[^(]*>)?\(\s*"(\w+)"/g)].map(
    (match) => match[1],
  );
  // A call whose name the pattern can't read, such as one held in a variable,
  // would otherwise go unchecked.
  expect(invoked).toHaveLength(api.match(/\binvoke[<(]/g)?.length ?? 0);

  expect(registered.length).toBeGreaterThan(0);
  expect([...invoked].sort()).toEqual([...registered].sort());
});
