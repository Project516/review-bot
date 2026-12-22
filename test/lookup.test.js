import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { definitionsOf, downloadTree, filesNamedIn, headContext, identifiers, namesIn, readFileAt, textsOf, usesOf, windowOf } from "../src/lookup.js";

const tree = fileURLToPath(new URL("./fixtures/tree", import.meta.url));

test("a file is read from the tree, and a path outside it is refused", () => {
  assert.match(readFileAt(tree, "pkg/exceptions.py"), /class IncompleteRead/);
  assert.equal(readFileAt(tree, "pkg/missing.py"), null);
  assert.equal(readFileAt(tree, "../../../package.json"), null, "a path that climbs out of the tree is not read");
  assert.equal(readFileAt(tree, "escape.json"), null, "a symlink to a file outside the tree is not followed");
});

test("windowOf numbers the lines, marks gaps, and leaves out the lines to skip", () => {
  const texts = textsOf("a\nb\nc\nd\ne\nf\ng\nh");
  assert.equal(windowOf(texts, [1e20], 1), "", "a line no file can have ends the search");
  assert.equal(windowOf(texts, [2], 1), "     1  a\n     2  b\n     3  c");
  assert.equal(windowOf(texts, [1, 8], 1), "     1  a\n     2  b\n   ...\n     7  g\n     8  h");
  assert.equal(windowOf(texts, [2], 1, 1, new Set([2])), "     1  a\n   ...\n     3  c");
});

test("the code around a change is shown without the lines the diff already shows", () => {
  const patch = "@@ -29,3 +29,4 @@\n line29 = 29\n+added = 1\n line30 = 30\n line31 = 31";
  const out = headContext(tree, [{ filename: "pkg/handler.py", status: "modified", patch }]);
  const text = out.get("pkg/handler.py");
  assert.match(text, /line1 = 1\n/, "the lines above, back to the guards of a long function");
  assert.doesNotMatch(text, /line31 = 31/, "a line the diff shows is left out");
  assert.match(text, /line60 = 60/, "and the lines below");
});

test("headContext lists only modified files it can read", () => {
  const patch = "@@ -1 +1 @@\n-x\n+y";
  const out = headContext(tree, [
    { filename: "pkg/handler.py", status: "modified", patch },
    { filename: "pkg/gone.py", status: "modified", patch },
    { filename: "pkg/new.py", status: "added", patch },
    { filename: "pkg/old.py", status: "removed", patch },
    { filename: "dist/a.js", status: "modified", patch },
  ], { ignore_paths: ["dist/"] });
  assert.deepEqual([...out.keys()], ["pkg/handler.py", "pkg/gone.py"]);
  assert.equal(out.get("pkg/gone.py"), null, "an unreadable file is null so the gap is named");
});

test("identifiers are the names a comment quotes in backticks", () => {
  assert.deepEqual(identifiers("`IncompleteRead` takes bytes, see `chunk.to_bytes()` and `actions/setup-python`"), ["IncompleteRead", "to_bytes"], "plain lowercase words are not names");
  assert.deepEqual(identifiers("Pass it to Python, then _incomplete_read gives IncompleteRead the wrong thing"), ["_incomplete_read", "IncompleteRead"], "a name that is not quoted is still a name, a capitalised word is not");
  assert.deepEqual(identifiers("no code here"), []);
  assert.equal(identifiers("`aa_1 bb_2 cc_3 dd_4`", 2).length, 2);
});

test("a name is found where it is declared, with the signature in view", () => {
  const [def] = definitionsOf(tree, ["IncompleteRead"]);
  assert.match(def, /### IncompleteRead, declared in pkg\/exceptions\.py/);
  assert.match(def, /def __init__\(self, partial: int, expected/, "the parameter type a comment would be checked against");
  const [constant] = definitionsOf(tree, ["MAX_REDIRECTS"]);
  assert.match(constant, /MAX_REDIRECTS = 10/);
  assert.deepEqual(definitionsOf(tree, ["NoSuchThing"]), []);
  assert.deepEqual(definitionsOf(tree, ["TransportError"]).length, 1, "a line that only uses the name is not its declaration");
});

test("a method with no declaring keyword is found by its return type, and its callers are listed", () => {
  const [def, ...rest] = definitionsOf(tree, ["readChunk"]);
  assert.match(def, /### readChunk, declared in app\/Reader\.java\n +4 {4}static byte\[\] readChunk\(InputStream in\)/);
  assert.equal(rest.length, 0, "a return statement that calls it is not a declaration");
  const uses = usesOf(tree, ["readChunk"]);
  assert.equal(uses.length, 1);
  assert.match(uses[0], /### readChunk, called in app\/Main\.java[\s\S]*return Reader\.readChunk\(in\);/);
  assert.deepEqual(definitionsOf(tree, ["readChunk"], { shown: new Map([["app/Reader.java", new Set([4])]]) }), [], "a line the diff shows is not repeated");
});

test("a patch gives the names it uses and the functions it changes", () => {
  const patch = "@@ -3,3 +3,4 @@ static int outer(int a) {\n   int b = 1;\n+  Chunk c = readChunk(b);\n-void gone(int x) {\n+  return total(c);";
  assert.deepEqual(namesIn([patch, undefined]), { used: ["readChunk", "Chunk", "total"], changed: ["outer", "gone"] });
  assert.deepEqual(namesIn(["+  switch (kind(x)) {\n+  } catch (e) {"]), { used: ["kind"], changed: [] }, "a keyword is not a name");
  assert.deepEqual(namesIn([`+${"a".repeat(200000)}`]), { used: [], changed: [] }, "a line of data is skipped, not searched");
});

test("a file the author names is read, around the line when there is one", () => {
  const files = filesNamedIn(tree, "See pkg/exceptions.py and `app/Main.java:3`, not ../../../package.json or missing.js");
  assert.deepEqual([...files.keys()], ["pkg/exceptions.py", "app/Main.java:3"]);
  assert.match(files.get("pkg/exceptions.py"), /MAX_REDIRECTS/);
  assert.match(filesNamedIn(tree, "app/Main.java:99999999999999999999").get("app/Main.java:99999999999999999999"), /class Main/, "a line past the end shows the file");
});

// GitHub's tarball has one top-level folder holding the repository.
const tarball = () => spawnSync("tar", ["-czf", "-", "-C", fileURLToPath(new URL("./fixtures", import.meta.url)), "tree"], { maxBuffer: 1e6 }).stdout;

function serving(t, res) {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  globalThis.fetch = async () => res;
}

// Inside node_modules so a run leaves nothing to commit and stays out of the OS tmpdir.
const scratch = fileURLToPath(new URL("../node_modules/.scratch", import.meta.url));
const useScratch = (t) => {
  mkdirSync(scratch, { recursive: true });
  t.after(() => delete process.env.RUNNER_TEMP);
  process.env.RUNNER_TEMP = scratch;
};

test("the repository is downloaded without its top-level folder and can be read", async (t) => {
  useScratch(t);
  serving(t, new Response(tarball()));
  const dir = await downloadTree("token", "o/r", "abc");
  assert.match(readFileAt(dir, "pkg/exceptions.py"), /class IncompleteRead/);
});

test("a repository over the size limit, or a refused download, is an error and leaves nothing behind", async (t) => {
  useScratch(t);
  const before = readdirSync(scratch).length;
  serving(t, new Response(tarball()));
  await assert.rejects(downloadTree("token", "o/r", "abc", { maxBytes: 10 }), /too large/);
  serving(t, new Response("no", { status: 404 }));
  await assert.rejects(downloadTree("token", "o/r", "abc"), /tarball 404/);
  assert.equal(readdirSync(scratch).length, before, "the half-extracted tree is removed");
});

test("a long run of path characters is scanned once", () => {
  const start = performance.now();
  assert.equal(filesNamedIn(tree, "a".repeat(65000)).size, 0);
  assert.ok(performance.now() - start < 2000);
});

test("a search that could not start is an error, not an empty result", () => {
  assert.throws(() => definitionsOf(`${tree}/missing`, ["IncompleteRead"]), /ENOENT/);
});

test("a name that is not an identifier is not searched for", () => {
  assert.deepEqual(definitionsOf(tree, ["IncompleteRead|.*", "a b"]), []);
});
