// test/cwd-path.test.mjs — cwd normalization shared by the server and backends
import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { cwdEquals, expandHome, normalizeCwd } from "../cwd-path.mjs";

const IS_WIN = process.platform === "win32";

test("expandHome expands ~ with either separator", () => {
  assert.equal(expandHome("~"), homedir());
  assert.equal(expandHome("~/a"), homedir() + "/a");
  assert.equal(expandHome("~\\a"), homedir() + "\\a");
  assert.equal(expandHome("~user/a"), "~user/a");
});

test("normalizeCwd drops a trailing separator and keeps the root", () => {
  const root = resolve("/");
  const d = join(root, "x", "proj");
  assert.equal(normalizeCwd(d + sep), d);
  assert.equal(normalizeCwd(d + "/"), d);
  assert.equal(normalizeCwd(root), root);
  assert.equal(normalizeCwd("~/"), homedir());
});

test("normalizeCwd leaves empty and relative values alone", () => {
  assert.equal(normalizeCwd(""), "");
  assert.equal(normalizeCwd("rel/x/"), "rel/x/");
  assert.equal(normalizeCwd(undefined), undefined);
});

test("cwdEquals ignores trailing separators", () => {
  const d = join(resolve("/"), "x", "proj");
  assert.ok(cwdEquals(d, d + sep));
  assert.ok(!cwdEquals(d, d + "2"));
  assert.ok(!cwdEquals("", d));
});

test(
  "Windows: forward slashes, drive-letter case and path case are folded",
  { skip: !IS_WIN },
  () => {
    assert.equal(normalizeCwd("c:/Users/x/proj/"), "C:\\Users\\x\\proj");
    assert.equal(normalizeCwd("C:/"), "C:\\");
    assert.ok(cwdEquals("C:/Users/X/Proj/", "c:\\users\\x\\proj"));
  },
);
