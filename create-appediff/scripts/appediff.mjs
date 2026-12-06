// Build an appediff (the appedia of a change) in one command:
//
//   node appediff.mjs --repo <repo> --lang go|python|ts [--base <rev>] [--head <rev>|WORKTREE]
//                     [--out <repo>/tmp/appediff] [--infra <terraform dir in the repo>]
//                     [--src <dir>] [--exclude a,b] [--python "<command>"]
//                     [--appedia <dir>] [--no-appedia] [--collect-coverage] [--rebuild]
//
// 1. Checks out base and head (git archive; WORKTREE copies tracked working-tree files) into <out>/.work, runs the language's extractor (and the Terraform one with
//    --infra) on each side, and merges each pair into a diff model (merge.mjs).
// 2. Lists every changed file with its hunks (files.mjs).
// 3. When <out>/data/content.js does not exist yet, writes a first one: seeded from
//    <repo>/appedia/data/content.js when the repo has an appedia (unless --no-appedia),
//    otherwise from assets/content.template.js.
// 4. Builds the site into <out> (build.mjs).
//
// --rebuild skips 1-3 and rebuilds from <out>/.work: use it while writing content.js.
// --base defaults to the merge-base of HEAD with the default branch; --head to HEAD.
import { execFileSync, spawnSync } from "node:child_process";
import { evidencePaths, seedTesting } from "./testing.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { copyTracked, trackedPaths, inventory, makeIndex, readContent } from "./impact.mjs";

const args = {};
const repeated = new Set(["go-env", "pre-test", "go-package", "file", "file-glob"]);
const tokens = process.argv.slice(2);
for (let i = 0; i < tokens.length; i++) {
  if (!tokens[i].startsWith("--")) continue;
  const name = tokens[i].slice(2);
  const hasValue = tokens[i + 1] !== undefined && !tokens[i + 1].startsWith("--");
  const value = hasValue ? tokens[++i] : true;
  if (repeated.has(name)) {
    if (!hasValue) { console.error(`--${name} requires a value`); process.exit(2); }
    (args[name] ??= []).push(value);
  } else args[name] = value;
}
const options = names => names.flatMap(name => (args[name] || []).flatMap(value => ["--" + name, value]));
const skill = join(dirname(fileURLToPath(import.meta.url)), "..");
const usage = "usage: node appediff.mjs --repo <repo> --lang go|python|ts [--base <rev>] [--head <rev>|WORKTREE] [--out <dir>] [--infra <dir>] [--src <dir>] [--exclude a,b] [--python \"<command>\"] [--appedia <dir>] [--no-appedia] [--collect-coverage [--go-env NAME=VALUE] [--pre-test command] [--go-package pattern] [--go-tags tags]] [--file path] [--file-glob pattern] [--rebuild]";
if (!args.repo || !["go", "python", "ts"].includes(args.lang)) { console.error(usage); process.exit(2); }
if (!args["collect-coverage"] && ["go-env", "pre-test", "go-package", "go-tags"].some(name => args[name])) {
  console.error("Go run options require --collect-coverage");
  process.exit(2);
}
if (args["collect-coverage"] && (args.rebuild || args.lang !== "go")) {
  console.error("--collect-coverage requires a fresh Go run. Use --test-evidence to import paired profiles.");
  process.exit(2);
}
const repo = resolve(args.repo);
const out = resolve(args.out || join(repo, "tmp", "appediff"));
const conventional = join(repo, "appedia");
function findAppedia() {
  if (args["no-appedia"]) return conventional;
  if (args.appedia) return resolve(args.appedia);
  if (existsSync(join(conventional, "data", "content.js"))) return conventional;
  const paths = new Set(trackedPaths(repo));
  const tail = "/.maintenance/baseline.json";
  const sites = [...paths].filter(path => path.endsWith(tail))
    .map(path => path.slice(0, -tail.length))
    .filter(path => {
      if (!paths.has(path + "/data/content.js") || !existsSync(join(repo, path, "data", "content.js"))) return false;
      try { return JSON.parse(readFileSync(join(repo, path, ".maintenance", "baseline.json"), "utf8")).version === 1; }
      catch { return false; }
    });
  if (sites.length === 1) return join(repo, sites[0]);
  if (sites.length > 1) console.error(`Multiple Appedia sites: ${sites.join(", ")}. Select one with --appedia <dir>.`);
  return conventional;
}
const appediaDir = findAppedia();
const appediaContent = join(appediaDir, "data", "content.js");
const appediaManifest = join(appediaDir, ".maintenance", "baseline.json");
const seedExclude = !args["no-appedia"] && existsSync(appediaManifest) ? (JSON.parse(readFileSync(appediaManifest, "utf8")).settings?.exclude || "").split(",").map(s => s.trim()).filter(Boolean) : [];
const work = join(out, ".work");
if (args.appedia && !args["no-appedia"] && !existsSync(appediaContent)) {
  console.error(`No Appedia content found at ${appediaContent}`);
  process.exit(2);
}
// the site itself lives in the working tree: never diff it against base
const outRel = relative(repo, out);
const gitRaw = (...a) => execFileSync("git", ["-C", repo, ...a], { maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }).toString();
const git = (...a) => gitRaw(...a).trim();
const fail = msg => { console.error(msg); process.exit(1); };
function run(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  if (r.error) fail(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} ${argv.join(" ")} failed:\n${(r.stderr || "") + (r.stdout || "")}`.trim());
  return r;
}
const say = (r, n = 1) => { const lines = ((r.stdout || "") + (r.stderr || "")).trim().split("\n").filter(l => !/DeprecationWarning|trace-deprecation/.test(l)); console.log(lines.slice(-n).join("\n")); };

/* ---------- the range ---------- */
function defaultBranch() {
  try { return git("symbolic-ref", "--short", "refs/remotes/origin/HEAD"); } catch { /* no remote HEAD */ }
  for (const b of ["main", "master", "dev", "develop"]) { try { git("rev-parse", "--verify", "--quiet", b); return b; } catch { /* next */ } }
  return null;
}
const head = args.head || "HEAD";
let base = args.base;
if (!base && !args.rebuild) {
  const b = defaultBranch();
  if (!b) fail("no --base given and no default branch found (origin/HEAD, main, master, dev, develop): pass --base <rev>");
  base = git("merge-base", head === "WORKTREE" ? "HEAD" : head, b);
  console.log(`base: merge-base of ${head === "WORKTREE" ? "HEAD" : head} and ${b} = ${base.slice(0, 10)}`);
}

/* ---------- 1. extract both sides and merge ---------- */
function pythonCmd() {
  if (typeof args.python === "string") return args.python.split(/\s+/);
  // the extractor parses with the running Python's grammar: prefer a recent one through uv
  return spawnSync("uv", ["--version"]).status === 0 ? ["uv", "run", "--python", "3.13", "--no-project", "python"] : ["python3"];
}
function checkout(rev, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (rev === "WORKTREE") {
    copyTracked(repo, dir, trackedPaths(repo), [outRel.split(sep).join("/")]);
  } else {
    const tar = execFileSync("git", ["-C", repo, "archive", rev], { maxBuffer: 1 << 30 });
    execFileSync("tar", ["-x", "-C", dir], { input: tar, maxBuffer: 1 << 30 });
  }
}
function extract(dir, outFile) {
  const ex = typeof args.exclude === "string" ? args.exclude : "";
  const src = typeof args.src === "string" ? ["--src", args.src] : [];
  if (args.lang === "go") return run("go", ["run", ".", "-root", dir, "-source-root", repo, "-out", outFile, ...(ex ? ["-exclude", ex] : [])], { cwd: join(skill, "scripts", "extract-go"), env: { ...process.env, GOWORK: "off" } });
  if (args.lang === "python") { const [py, ...pre] = pythonCmd(); return run(py, [...pre, join(skill, "scripts", "extract-python", "extract.py"), "--root", dir, ...src, "--out", outFile, ...(ex ? ["--exclude", ex] : [])]); }
  return run("node", [join(skill, "scripts", "extract-ts", "extract.mjs"), "--root", dir, "--typescript-root", repo, ...src, "--out", outFile, ...(ex ? ["--exclude", ex] : [])]);
}
const EMPTY_INFRA = { language: "hcl", module: "", packages: {}, relations: [], dataflow: [], usedBy: {} };
if (!args.rebuild) {
  mkdirSync(work, { recursive: true });
  // Changed files also scope dependency usage in the head checkout.
  say(run("node", [join(skill, "scripts", "files.mjs"), "--repo", repo, "--base", base, "--head", head, "--out", join(work, "files.json"), ...(outRel && !outRel.startsWith("..") ? ["--ignore", outRel] : [])]));
  for (const [side, rev] of [["base", base], ["head", head]]) {
    const dir = join(work, side);
    checkout(rev, dir);
    say(extract(dir, join(work, side + "-model.json")));
    const appediaRel = relative(repo, appediaDir).split(sep).join("/");
    const outSide = relative(repo, out).split(sep).join("/");
    writeFileSync(join(work, side + "-files.json"), JSON.stringify(inventory(dir, { output: appediaRel, outputExtra: [outSide], exclude: seedExclude, snapshot: true })) + "\n");
    if (typeof args.infra === "string") {
      const tf = join(dir, args.infra);
      const has = existsSync(tf) && readdirSync(tf).some(f => f.endsWith(".tf"));
      if (has) say(run("python3", [join(skill, "scripts", "extract-terraform", "extract.py"), "--root", tf, "--out", join(work, side + "-infra.json")]));
      else { writeFileSync(join(work, side + "-infra.json"), JSON.stringify(EMPTY_INFRA) + "\n"); console.log(`${side}: no .tf files in ${args.infra}, empty infrastructure`); }
    }
    if (side === "head") say(run("python3", [join(skill, "scripts", "dependencies.py"), "--root", dir, "--source-root", repo, "--lang", args.lang, "--files", join(work, "files.json"), "--out", join(work, "dependencies.json"), "--exclude", typeof args.exclude === "string" ? args.exclude : ""]));
    const evidencePath = join(work, side + "-test-evidence.json");
    const evidenceIgnores = [appediaRel, outSide, "tmp/appediff"].filter(path => path && path !== ".." && !path.startsWith("../"));
    const evidenceArgs = [join(skill, "scripts", "test-evidence.py"), "--root", dir, "--snapshot",
      ...(rev === "WORKTREE" ? ["--explicit-root", repo] : []),
      "--revision", rev === "WORKTREE" ? "WORKTREE" : git("rev-parse", rev),
      "--out", evidencePath, "--source-root", repo, "--exclude", typeof args.exclude === "string" ? args.exclude : "",
      ...evidenceIgnores.flatMap(path => ["--ignore-path", path]), "--allow-missing-files", ...options(["file", "file-glob"])];
    say(run("python3", evidenceArgs));
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
    if (args["collect-coverage"]) {
      const coveragePath = join(work, side + "-coverage-evidence.json");
      rmSync(coveragePath, { force: true });
      console.log(`Collecting ${side} statement coverage`);
      const [script, ...endpointArgs] = evidenceArgs;
      const collection = spawnSync("python3", [script, ...endpointArgs, "--out", coveragePath, "--run-go-coverage", ...options(["go-env", "pre-test", "go-package"]), ...(typeof args["go-tags"] === "string" ? ["--go-tags", args["go-tags"]] : [])], { encoding: "utf8", maxBuffer: 1 << 28 });
      if (existsSync(coveragePath)) {
        const measured = JSON.parse(readFileSync(coveragePath, "utf8"));
        if (measured.head.fingerprint === evidence.head.fingerprint) {
          evidence.coverage = measured.coverage;
          evidence.head = measured.head;
          writeFileSync(evidencePath, JSON.stringify(evidence) + "\n");
        } else console.error(`Coverage source for ${side} changed after extraction. Reprepare this endpoint.`);
      }
      if (collection.status !== 0) {
        console.error(`Coverage failed for ${side}. See ${coveragePath.replace(/\.json$/, ".go-test.jsonl")}`);
        if (collection.error || collection.stderr) console.error(collection.error || collection.stderr.trim());
      }
    }
    const extracted = JSON.parse(readFileSync(join(work, side + "-model.json"), "utf8"));
    extracted.testFingerprints = { head: evidence.head.fingerprint };
    writeFileSync(join(work, side + "-model.json"), JSON.stringify(extracted) + "\n");
    rmSync(dir, { recursive: true, force: true });
  }
  const testBase = JSON.parse(readFileSync(join(work, "base-test-evidence.json"), "utf8"));
  const testHead = JSON.parse(readFileSync(join(work, "head-test-evidence.json"), "utf8"));
  const coverage = { base: testBase.coverage?.head, head: testHead.coverage?.head };
  writeFileSync(join(work, "test-evidence.json"), JSON.stringify({ version: 1, collectedAt: testHead.collectedAt, base: testBase.head, head: testHead.head, coverage }) + "\n");
  say(run("node", [join(skill, "scripts", "merge.mjs"), "--base", join(work, "base-model.json"), "--head", join(work, "head-model.json"), "--out", join(work, "model.json")]));
  if (typeof args.infra === "string") say(run("node", [join(skill, "scripts", "merge.mjs"), "--base", join(work, "base-infra.json"), "--head", join(work, "head-infra.json"), "--out", join(work, "infra.json")]));
  else rmSync(join(work, "infra.json"), { force: true });
}
if (!existsSync(join(work, "model.json"))) fail(`nothing to rebuild in ${work}: run without --rebuild first`);
const hasInfra = existsSync(join(work, "infra.json"));

/* ---------- 3. first content.js ---------- */
const contentPath = join(out, "data", "content.js");
if (!existsSync(contentPath)) {
  mkdirSync(dirname(contentPath), { recursive: true });
  const model = JSON.parse(readFileSync(join(work, "model.json"), "utf8"));
  const infra = hasInfra ? JSON.parse(readFileSync(join(work, "infra.json"), "utf8")) : null;
  const files = JSON.parse(readFileSync(join(work, "files.json"), "utf8"));
  const template = readFileSync(join(skill, "assets", "content.template.js"), "utf8");
  if (existsSync(appediaContent) && !args["no-appedia"]) {
    const provenance = appediaProvenance(appediaDir, work, files);
    writeFileSync(contentPath, seedFromAppedia(appediaContent, model, infra, files, template, provenance));
    console.log(`content: seeded from ${appediaContent} -> ${contentPath} (${provenance})`);
  } else {
    const app = (model.module || repo.split("/").pop()).split("/").pop().toUpperCase();
    writeFileSync(contentPath, template.replace('app: "APP"', `app: ${JSON.stringify(app)}`).replace('language: "go"', `language: ${JSON.stringify(model.language)}`).replace('title: "APP · change review"', `title: ${JSON.stringify(app + " · " + files.subject)}`));
    console.log(`content: new from the template -> ${contentPath}${args["no-appedia"] ? "" : " (use --appedia <dir> to seed from a custom site)"}`);
  }
}

// Keep from an appedia what describes the code (packages, map, outside systems, infrastructure)
// and the flows the change touches; drop what the appediff does not show (rules, tasks, the
// onboarding path, untouched flows). The review is always written fresh.
function appediaProvenance(dir, work, files) {
  const manifestPath = join(dir, ".maintenance", "baseline.json");
  if (!existsSync(manifestPath)) return "unknown provenance: no accepted appedia baseline metadata";
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.version !== 1) return `unknown provenance: unsupported baseline version ${manifest.version}`;
    const baseFiles = JSON.parse(readFileSync(join(work, "base-files.json"), "utf8"));
    const headFiles = JSON.parse(readFileSync(join(work, "head-files.json"), "utf8"));
    const same = snapshot => JSON.stringify(manifest.files) === JSON.stringify(snapshot);
    if (same(baseFiles)) return "baseline matches change base";
    if (same(headFiles)) return "baseline matches change head";
    if (manifest.git?.commit && files.base && manifest.git.commit.startsWith(files.base)) return "baseline commit matches change base; file history differs or is unavailable";
    if (manifest.git?.commit && files.head && manifest.git.commit.startsWith(files.head)) return "baseline commit matches change head; file history differs or is unavailable";
    return "baseline matches neither change endpoint";
  } catch (e) { return `unknown provenance: ${e.message}`; }
}

function changedSymbols(model) {
  const refs = new Set();
  for (const [pid, pkg] of Object.entries(model.packages || {})) {
    for (const section of ["types", "funcs", "methods"]) {
      for (const [name, item] of Object.entries(pkg[section] || {})) {
        if (["added", "removed", "changed", "moved"].includes(item.ch)) refs.add(`${pid}.${name}`);
      }
    }
  }
  return refs;
}

function seedFromAppedia(path, model, infra, files, template, provenance) {
  const ctx = { window: {} };
  vm.runInNewContext(readFileSync(path, "utf8"), ctx);
  const a = ctx.window.APPEDIA_CONTENT;
  const tctx = { window: {} };
  vm.runInNewContext(template, tctx);
  const review = tctx.window.APPEDIA_CONTENT.review;
  const index = makeIndex(a, model, infra);
  const changes = [...changedSymbols(model)];
  const changedFiles = new Set(files.files.flatMap(f => [f.path, f.old].filter(Boolean)));
  const touched = id => {
    const item = index.items.find(x => x.kind === "flow" && x.id === id);
    return !!item && (item.refs.some(ref => changes.some(ch => ch === ref || ch.startsWith(ref + "."))) || item.files.some(file => changedFiles.has(file)));
  };
  const flows = Object.fromEntries(Object.entries(a.flows || {}).filter(([id]) => touched(id)));
  const tests = seedTesting(a.tests, flows, [...changedFiles], changes);
  for (const f of tests?.features || []) for (const scenario of f.scenarios || []) for (const id of scenario.flows || []) if (a.flows?.[id]) flows[id] = a.flows[id];
  const packages = JSON.parse(JSON.stringify(a.packages || {}));
  for (const p of Object.values(packages)) p.rules = [];
  const c = {
    app: a.app, title: `${a.app} · ${files.subject}`, language: a.language || model.language,
    externals: a.externals, flowKinds: a.flowKinds, packages, map: a.map,
    flowGroups: (a.flowGroups || []).map(g => ({ ...g, flows: g.flows.filter(id => flows[id]) })).filter(g => g.flows.length),
    flows, tests, review, infra: infra ? a.infra : undefined, seedProvenance: provenance
  };
  return `/* appediff content: the one file to edit (see the create-appediff skill's references/content-guide.md).
 * Seeded from ${path}: packages, map, outside systems${infra ? ", infrastructure" : ""} and the ${Object.keys(flows).length} flow(s)
 * the change touches. Write the review, mark the flow steps, add flows for what no flow covers yet. */
window.APPEDIA_CONTENT = ${JSON.stringify(c, null, 2)};
`;
}

function writeReviewBrief() {
  const load = name => JSON.parse(readFileSync(join(work, name + ".json"), "utf8"));
  const { base, head, subject, files } = load("files");
  const model = load("model");
  const content = readContent(contentPath);
  const evidence = args["test-evidence"] ? JSON.parse(readFileSync(args["test-evidence"], "utf8"))
    : existsSync(join(work, "test-evidence.json")) ? load("test-evidence") : {};
  const coverageStatus = side => evidence.coverage?.[side]?.result || "not collected";
  const lines = ["# Review brief", "", `${base} → ${head} · ${subject}`,
    `Coverage runs · base ${coverageStatus("base")}, head ${coverageStatus("head")}`];
  const append = (title, rows, detail, limit = 12) => {
    lines.push("", `## ${title} (${rows.length})`);
    for (const row of rows.slice(0, limit)) lines.push("- " + row);
    if (rows.length > limit) lines.push(`- ${rows.length - limit} more in ${detail}`);
  };
  const roleGaps = Object.keys(model.packages).filter(id => !content.packages?.[id]?.role);
  const refs = changedSymbols(model);
  const candidates = Object.entries(content.flows || {}).map(([id, flow]) => ({
    label: `${id} · ${flow.title}`,
    changedSteps: (flow.steps || []).filter(step => step[6] || refs.has(step[5])).length
  })).sort((a, b) => b.changedSteps - a.changedSteps).map(flow => flow.label);
  const scenarios = (content.tests?.features || []).flatMap(feature => (feature.scenarios || [])
    .filter(scenario => feature.needsReview || scenario.status === "unassessed")
    .map(scenario => {
      const sources = (scenario.evidence || []).flatMap(id => {
        const paths = evidencePaths(content.tests.evidence?.find(item => item.id === id));
        return paths.length ? paths : [id];
      });
      return `${feature.id}/${scenario.id}${sources.length ? " · " + [...new Set(sources)].join(", ") : ""}`;
    }));
  const testFiles = files.filter(file => evidence.head?.files?.[file.path] || evidence.base?.files?.[file.old || file.path]);
  const sourceFiles = [...files].sort((a, b) => Number(inAppedia(a.path)) - Number(inAppedia(b.path)));
  const fileRow = file => `${file.status} ${JSON.stringify(file.path)}${file.old ? " ← " + JSON.stringify(file.old) : ""} (+${file.adds} −${file.dels})`;
  append("Changed files", sourceFiles.map(fileRow), "files.json", 20);
  append("Changed test sources", testFiles.map(fileRow), "test-evidence.json");
  append("Flow candidates", candidates, "data/content.js");
  append("Test scenarios to review", scenarios, "data/content.js");
  append("Package roles to fill", roleGaps, "the model and data/content.js");
  const review = content.review || {};
  const placeholders = ["title", "summary", "door", "blast"].filter(key => !review[key] || /\bTODO\b/.test(review[key]));
  if (placeholders.length) lines.push("", `Complete the review fields ${placeholders.join(", ")}.`);
  if (content.seedProvenance) lines.push("", `Seed: ${content.seedProvenance}.`);
  lines.push("", "Verify candidates against the relevant Git diff and assertions. Cached models, file hunks, and source evidence are available in this directory.");
  const brief = join(work, "review-brief.md");
  writeFileSync(brief, lines.join("\n") + "\n");
  console.log(`review brief: ${brief}`);
}

const appediaRel = relative(repo, appediaDir).split(sep).join("/");
const inAppedia = path => !!appediaRel && !appediaRel.startsWith("../") && path.startsWith(appediaRel + "/");
writeReviewBrief();

/* ---------- 4. build ---------- */
const r = spawnSync("node", [join(skill, "scripts", "build.mjs"), "--model", join(work, "model.json"), ...(hasInfra ? ["--infra-model", join(work, "infra.json")] : []), "--files", join(work, "files.json"), ...(existsSync(join(work, "dependencies.json")) ? ["--dependencies", join(work, "dependencies.json")] : []), ...(args["test-evidence"] ? ["--test-evidence", args["test-evidence"]] : existsSync(join(work, "test-evidence.json")) ? ["--test-evidence", join(work, "test-evidence.json")] : []), "--content", contentPath, "--out", out], { encoding: "utf8" });
if (r.error) fail(r.error.message);
const log = join(work, "build.log");
writeFileSync(log, (r.stdout || "") + (r.stderr || ""));
process.stdout.write(r.stdout || "");
const diagnostics = (r.stderr || "").trim().split("\n").filter(Boolean);
const warnings = diagnostics.filter(line => line.startsWith("warning:"));
const errors = diagnostics.filter(line => !line.startsWith("warning:"));
if (warnings.length) console.error(`${warnings.length} build warning(s) · ${log}`);
if (errors.length) console.error(errors.slice(0, 16).join("\n"));
if (errors.length > 16) console.error(`${errors.length - 16} more diagnostic(s) · ${log}`);
if (r.status !== 0) { console.error(`\nThe build stopped on the problems above: fix ${contentPath} and run again with --rebuild.`); process.exit(r.status); }
console.log(`\nopen ${join(out, "index.html")}`);
