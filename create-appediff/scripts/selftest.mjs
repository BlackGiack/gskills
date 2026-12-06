// Self-test for the skill itself. Run it after changing anything in this skill:
//
//   npm install --prefix /tmp/appedia-smoke jsdom@24        # once
//   node scripts/selftest.mjs --jsdom /tmp/appedia-smoke
//
// For each fixture in tests/fixtures it makes a throwaway git repo (the fixture as base, then
// tests/changes/<name>.patch as a commit), runs appediff.mjs with tests/content/<name>.js,
// compares the change marks with tests/expected.json and smoke-tests the site. It then checks
// the working-tree mode (the same change, uncommitted), seeding from an appedia, and that the
// build refuses a review that names something that does not exist.
// Needs git, Node 18+, Graphviz, Go (orders-go) and Python 3.9+ (uv is used when present).
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, cpSync, rmSync, renameSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]] : acc), []));
if (!args.jsdom) { console.error("usage: node scripts/selftest.mjs --jsdom <dir with jsdom installed>\n  npm install --prefix /tmp/appedia-smoke jsdom@24"); process.exit(2); }
const skill = join(dirname(fileURLToPath(import.meta.url)), "..");
const expected = JSON.parse(readFileSync(join(skill, "tests", "expected.json"), "utf8"));
const work = mkdtempSync(join(tmpdir(), "appediff-selftest-"));
const CASES = { "orders-py": { lang: "python", infra: "infra" }, "orders-go": { lang: "go" } };

const run = (cmd, argv, opts = {}) => spawnSync(cmd, argv, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
let failures = 0;
const fail = (what, detail) => { failures++; console.log(`  ✗ ${what}${detail ? "\n    " + String(detail).trim().split("\n").join("\n    ") : ""}`); };
const ok = what => console.log(`  ✓ ${what}`);
const workspace = run("node", [join(skill, "tests", "workspace.mjs"), args.jsdom]);
if (workspace.status === 0) ok(workspace.stdout.trim()); else fail("Go workspace regression", workspace.stderr || workspace.stdout);
const dependencies = run("python3", [join(skill, "tests", "dependencies.py")]);
if (dependencies.status === 0) ok("dependency collector tests"); else fail("dependency collector tests", dependencies.stderr || dependencies.stdout);

for (const [command, file] of [["node", "testing.mjs"], ["python3", "test-evidence.py"]]) {
  const result = run(command, [join(skill, "tests", file)]);
  if (result.status === 0) ok(file + " passed"); else fail(file, result.stderr || result.stdout);
}

const impact = run("node", [join(skill, "tests", "impact.mjs")]);
if (impact.status === 0) ok("impact helpers: " + impact.stdout.trim()); else fail("impact helper tests", impact.stderr || impact.stdout);
const git = (repo, ...a) => run("git", ["-C", repo, "-c", "user.email=selftest@example.com", "-c", "user.name=selftest", ...a]);
const lastLine = s => (s || "").trim().split("\n").filter(l => !/DeprecationWarning|trace-deprecation/.test(l)).pop();

let repos = 0;
function makeRepo(name, commitChange) {
  const repo = join(work, `${name}-${++repos}`);
  cpSync(join(skill, "tests", "fixtures", name), repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "base");
  git(repo, "checkout", "-qb", "feature");
  const a = git(repo, "apply", "--index", join(skill, "tests", "changes", name + ".patch"));
  if (a.status !== 0) throw new Error("patch does not apply: " + a.stderr);
  if (commitChange) git(repo, "commit", "-qm", "the change");
  else git(repo, "reset", "-q", "--", ".");
  if (!commitChange) git(repo, "add", "--intent-to-add", "."); // keep new paths visible without staging contents
  return repo;
}
function appediff(repo, c, extra = []) {
  return run("node", [join(skill, "scripts", "appediff.mjs"), "--repo", repo, "--lang", c.lang, ...(c.infra ? ["--infra", c.infra] : []), ...extra]);
}
const site = repo => join(repo, "tmp", "appediff");
const useContent = (repo, file) => { mkdirSync(join(site(repo), "data"), { recursive: true }); copyFileSync(file, join(site(repo), "data", "content.js")); };
const loadModel = (dir, file, global) => { const ctx = { window: {} }; vm.runInNewContext(readFileSync(join(dir, "data", file), "utf8"), ctx); return ctx.window[global]; };
function chOf(m, key) {
  const [pk, a, b] = key.split("."), p = m.packages[pk];
  if (!p) return undefined;
  if (!a) return p.ch || "";
  const s = b ? p.methods[a + "." + b] : p.types[a] || p.funcs[a];
  return s ? s.ch || "" : undefined;
}
function compare(dir, want, filesExact) {
  const before = failures;
  const M = loadModel(dir, "model.js", "APPEDIA_MODEL"), D = loadModel(dir, "diff.js", "APPEDIA_DIFF");
  const MI = existsSync(join(dir, "data", "infra.js")) ? loadModel(dir, "infra.js", "APPEDIA_INFRA") : null;
  const diffs = [];
  for (const [k, v] of Object.entries(want.code || {})) if (chOf(M, k) !== v) diffs.push(`${k}: expected "${v}", got ${JSON.stringify(chOf(M, k))}`);
  for (const [k, v] of Object.entries(want.infra || {})) if (!MI || chOf(MI, k) !== v) diffs.push(`infra ${k}: expected "${v}", got ${MI ? JSON.stringify(chOf(MI, k)) : "no infra.js"}`);
  for (const [k, v] of Object.entries(want.movedFrom || {})) { const [pk, a] = k.split("."); const got = a ? (M.packages[pk].types[a] || {}).movedFrom : M.packages[pk].movedFrom; if (got !== v) diffs.push(`${k} moved from: expected ${v}, got ${got}`); }
  for (const [k, v] of Object.entries(want.movedTo || {})) { const [pk, a] = k.split("."); const got = (M.packages[pk].types[a] || {}).movedTo; if (got !== v) diffs.push(`${k} moved to: expected ${v}, got ${got}`); }
  for (const [k, v] of Object.entries(want.imports || {})) { const [a, b] = k.split(" -> "); const got = ((M.packages[a] || {}).importsCh || {})[b]; if (got !== v) diffs.push(`import ${k}: expected ${v}, got ${got}`); }
  for (const [k, v] of Object.entries(want.relations || {})) { const [a, kind, b] = k.split(" "); const r = M.relations.find(x => x.from === a && x.kind === kind && x.to === b); if (!r || (r.ch || "") !== v) diffs.push(`relation ${k}: expected ${v}, got ${r ? r.ch : "none"}`); }
  const paths = D.files.map(f => f.path);
  if (filesExact ? JSON.stringify(paths) !== JSON.stringify(want.files) : want.files.some(p => !paths.includes(p))) diffs.push(`files: expected ${filesExact ? "" : "at least "}${want.files.join(", ")}\n  got ${paths.join(", ")}`);
  if (diffs.length) fail("change marks match tests/expected.json", diffs.join("\n")); else if (failures === before) ok("change marks match tests/expected.json");
}
function smoke(dir, requireCoverage = false) {
  const dependencyView = run("node", [join(skill, "tests", "dependency-view.mjs"), dir, args.jsdom]);
  if (dependencyView.status !== 0) fail("dependency view", dependencyView.stderr || dependencyView.stdout); else ok(dependencyView.stdout.trim());
  const s = run("node", [join(skill, "scripts", "smoke.mjs"), "--site", dir, "--jsdom", args.jsdom, ...(requireCoverage ? ["--require-coverage"] : [])]);
  const out = (s.stdout || "").trim();
  if (s.status !== 0) fail("smoke", out || s.stderr); else ok("smoke: " + out.split("\n").join(" · "));
}

for (const [name, c] of Object.entries(CASES)) {
  console.log(`\n${name}`);
  // committed change
  const repo = makeRepo(name, true);
  useContent(repo, join(skill, "tests", "content", name + ".js"));
  const requireCoverage = c.lang === "go";
  const r = appediff(repo, c, requireCoverage ? ["--collect-coverage"] : []);
  if (r.status !== 0) { fail("appediff.mjs", r.stderr + r.stdout); continue; }
  ok("appediff.mjs: " + lastLine((r.stdout || "").split("\nopen ")[0]));
  compare(site(repo), expected[name], true);
  smoke(site(repo), requireCoverage);
  // the same change, uncommitted (--head WORKTREE): tracked edits including new paths
  const wt = makeRepo(name, false);
  useContent(wt, join(skill, "tests", "content", name + ".js"));
  writeFileSync(join(wt, "private notes.md"), "Untracked scratch");
  const w = appediff(wt, c, ["--base", "main", "--head", "WORKTREE"]);
  if (w.status !== 0) fail("appediff.mjs --head WORKTREE", w.stderr + w.stdout);
  else {
    ok("appediff.mjs --head WORKTREE");
    compare(site(wt), expected[name], false);
    const D = loadModel(site(wt), "diff.js", "APPEDIA_DIFF");
    if (D.files.some(f => f.path.startsWith("tmp/") || f.path === "private notes.md")) fail("the site's own files stay out of the diff", D.files.map(f => f.path).join(", "));
  }
}

console.log("\nfilesystem paths");
{
  const repo = makeRepo("orders-go", true);
  const previous = "from here/a % file.txt";
  const next = "to there/é%20.txt";
  const odd = " a b + # \tnew.txt";
  mkdirSync(join(repo, "from here"));
  writeFileSync(join(repo, previous), "Keep the same text across a rename.\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "add rename fixture");
  mkdirSync(join(repo, "to there"));
  renameSync(join(repo, previous), join(repo, next));
  writeFileSync(join(repo, odd), "unusual path\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "rename and add");
  useContent(repo, join(skill, "tests", "content", "orders-go.js"));
  const change = appediff(repo, CASES["orders-go"], ["--base", "HEAD^"]);
  if (change.status !== 0) fail("build unusual paths and a cross-folder rename", change.stderr || change.stdout);
  else {
    const diff = loadModel(site(repo), "diff.js", "APPEDIA_DIFF");
    if (!diff.files.some(f => f.path === odd && f.status === "A" && f.adds === 1)
        || !diff.files.some(f => f.path === next && f.old === previous && f.status === "R")) {
      fail("parse unusual paths and cross-folder renames", JSON.stringify(diff.files));
    } else ok("parse unusual paths and cross-folder renames");
    smoke(site(repo));
  }
  const empty = appediff(repo, CASES["orders-go"], ["--base", "HEAD"]);
  if (empty.status !== 0 || loadModel(site(repo), "diff.js", "APPEDIA_DIFF").files.length) {
    fail("build an empty change", empty.stderr || empty.stdout);
  } else smoke(site(repo));
}

console.log("\nseeding from an appedia");
{
  const repo = makeRepo("orders-py", true);
  mkdirSync(join(repo, "appedia", "data"), { recursive: true });
  copyFileSync(join(skill, "tests", "content", "orders-py-appedia.js"), join(repo, "appedia", "data", "content.js"));
  const r = appediff(repo, CASES["orders-py"]);
  const seeded = join(site(repo), "data", "content.js");
  if (!existsSync(seeded)) fail("content.js seeded", r.stderr + r.stdout);
  else {
    const ctx = { window: {} }; vm.runInNewContext(readFileSync(seeded, "utf8"), ctx);
    const C = ctx.window.APPEDIA_CONTENT, problems = [];
    if (!String(C.seedProvenance).includes("unknown provenance")) problems.push("a legacy appedia without metadata must report unknown provenance");
    if (JSON.stringify(Object.keys(C.flows)) !== '["place"]') problems.push(`flows: expected only "place" (touched), got ${Object.keys(C.flows)}`);
    if (C.rules || C.tasks || C.concepts || C.path) problems.push("rules, tasks, concepts and path must be left out");
    if (C.packages.orders.role !== "Orders and the service that places them." || C.packages.orders.rules.length) problems.push("package entries must be kept, without rule links");
    if (!C.map || !C.map.modes) problems.push("the map must be kept");
    if (!/TODO/.test(C.review.summary)) problems.push("the review must start from the template");
    if (!readFileSync(join(site(repo), ".work", "review-brief.md"), "utf8").includes("Package roles to fill")) problems.push("the review brief must be usable before the draft builds");
    if (problems.length) fail("seeded content", problems.join("\n")); else ok("seeded: packages, map and the touched flow kept; rules, tasks, tour and untouched flow left out");
    if (r.status === 1 && /review\.summary still says TODO/.test(r.stderr) && /package events needs label, sub and role/.test(r.stderr)) ok("the build refuses the seeded review until it is written, and asks for the new packages' roles");
    else fail("the build refuses a TODO review", `exit ${r.status}\n${r.stderr}`);
  }
}

console.log("\nvalidation");
{
  const repo = makeRepo("orders-py", true);
  mkdirSync(join(site(repo), "data"), { recursive: true });
  writeFileSync(join(site(repo), "data", "content.js"), readFileSync(join(skill, "tests", "content", "orders-py.js"), "utf8")
    .replace("[[orders.OrderService.cancel]]", "[[orders.OrderService.cancell]]").replace("[[flow:place.4]]", "[[flow:place.9]]").replace("[[file:orders/events/bus.py]]", "[[file:orders/bus.py]]").replace("place: {", 'place: { sources: { refs: ["missing.Helper"], files: [] },'));
  const r = appediff(repo, CASES["orders-py"]);
  const want = ["review: unknown reference orders.OrderService.cancell", "review: no flow place.9", "review: orders/bus.py is not a changed file", "flow place.sources: unknown reference missing.Helper"];
  const missing = want.filter(w => !r.stderr.includes(w));
  if (r.status === 1 && !missing.length) ok("build rejects unknown review links and supporting sources");
  else fail("build rejects unknown review links", `exit ${r.status}; missing: ${missing.join("; ")}\n${r.stderr}`);
}

const testingRepo = makeRepo("orders-go", true);
useContent(testingRepo, join(skill, "tests", "content", "orders-go.js"));
const testingBuild = appediff(testingRepo, CASES["orders-go"]);
if (testingBuild.status !== 0) fail("testing fixture build", testingBuild.stderr || testingBuild.stdout);
const testingSite = site(testingRepo);
const testingView = run("node", [join(skill, "tests", "testing-view.mjs"), testingSite, args.jsdom]);
if (testingView.status === 0) ok(testingView.stdout.trim()); else fail("Tests view", testingView.stderr || testingView.stdout);

rmSync(work, { recursive: true, force: true });
console.log(failures ? `\n${failures} failure(s)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
