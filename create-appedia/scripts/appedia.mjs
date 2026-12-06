// Prepare, rebuild and finalize an appedia update without replacing its hand-written content.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, relative, sep, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import vm from "node:vm";
import { fileSources } from "./file-sources.mjs";
import { copyTracked, trackedPaths, gitInfo, inventory, inventoryDiff, makeImpact, makeIndex, readContent, sha } from "./impact.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((out, a, i, all) => a.startsWith("--") ? [...out, [a.slice(2), all[i + 1] !== undefined && !all[i + 1].startsWith("--") ? all[i + 1] : true]] : out, []));
const skill = dirname(fileURLToPath(import.meta.url));
const repo = resolve(args.repo || "."), out = resolve(args.out || join(repo, "appedia")), state = join(out, ".maintenance"), pendingPath = join(state, "pending");
let pending = pendingPath;
const contentPath = join(out, "data", "content.js"), baselinePath = join(state, "baseline.json");
const fail = message => { console.error(message); process.exit(1); };
const run = (cmd, argv, opts = {}) => {
  const r = spawnSync(cmd, argv, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(" ")} failed:\n${r.stderr || r.stdout}`);
  return r.stdout || "";
};
if (!["prepare", "rebuild", "finalize", "refresh-renderer"].includes(args.action)) fail("usage: node appedia.mjs --action prepare|rebuild|finalize|refresh-renderer --repo <repo> [--out <appedia>] [--lang go|python|ts] [--src dir] [--exclude a,b] [--python command] [--infra dir] [--test-evidence tests.json] [--jsdom dir] [--require-coverage]");

function loadJs(path, key) {
  const ctx = { window: {} }; vm.runInNewContext(readFileSync(path, "utf8"), ctx, { timeout: 1000 });
  if (!ctx.window[key]) fail(`${path} does not set window.${key}`);
  return ctx.window[key];
}
function loadModels() {
  const code = JSON.parse(readFileSync(join(pending, "model.json"), "utf8"));
  const infraPath = join(pending, "infra.json");
  return { code, infra: existsSync(infraPath) ? JSON.parse(readFileSync(infraPath, "utf8")) : null };
}
function settings() {
  const stored = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
  if (stored && stored.version !== 1) fail(`unsupported appedia baseline version ${stored.version}`);
  const old = stored?.settings || {};
  let priorLang = old.language;
  if (!priorLang && existsSync(join(out, "data", "model.js"))) priorLang = loadJs(join(out, "data", "model.js"), "APPEDIA_MODEL").language;
  const lang = args.lang || priorLang;
  if (!["go", "python", "ts"].includes(lang)) fail("first prepare requires --lang go|python|ts");
  if (lang === "go" && args.src && args.src !== ".") fail("the Go extractor uses the module root; pass the repository with --repo and omit --src");
  if (!existsSync(baselinePath) && existsSync(join(out, "data", "model.js")) && args.exclude === undefined) fail("legacy appedia has no saved exclusion settings; pass --exclude explicitly (use --exclude \"\" for none)");
  if (!existsSync(baselinePath) && existsSync(join(out, "data", "model.js")) && lang !== "go" && args.src === undefined) fail("legacy appedia has no saved source-root setting; pass --src explicitly (use --src . for the repository root)");
  if (!existsSync(baselinePath) && existsSync(join(out, "data", "infra.js")) && !args.infra) fail("legacy infrastructure appedia has no saved Terraform root; pass --infra <directory>");
  const infra = args.infra || old.infra || "";
  const python = args.python ?? old.python ?? (lang === "python" ? (spawnSync("uv", ["--version"], { stdio: "ignore" }).status === 0 ? "uv run --python 3.13 --no-project python" : "python3") : "");
  const src = args.src ?? old.src ?? "";
  for (const [name, value] of [["src", src], ["infra", infra]]) if (value && (isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value) || value.replaceAll("\\", "/").split("/").includes(".."))) fail(`${name} must be a repository-relative path`);
  return { language: lang, src, exclude: args.exclude ?? old.exclude ?? "", python, infra };
}
const outputPrefix = relative(repo, out).split(sep).join("/");
const evidenceOptions = ["--ignore-path", "tmp/appediff", ...(outputPrefix && !outputPrefix.startsWith("../") && outputPrefix !== ".." ? ["--ignore-path", outputPrefix] : [])];
const sourceFiles = config => inventory(repo, { output: outputPrefix, exclude: config.exclude.split(",").map(s => s.trim()).filter(Boolean) });
const probe = (cmd, argv) => { const r = spawnSync(cmd, argv, { encoding: "utf8" }); return r.status === 0 ? (r.stdout + r.stderr).trim() : "unavailable"; };
function toolchain(config) {
  const t = { node: probe("node", ["--version"]), dot: probe("dot", ["-V"]), unflatten: probe("unflatten", ["-V"]) };
  if (config.language === "go") t.go = probe("go", ["version"]);
  if (config.language === "python" || config.infra) t.python = probe("python3", ["--version"]);
  if (config.language === "python") { const [cmd, ...pre] = config.python.split(/\s+/); t.pythonProject = probe(cmd, [...pre, "--version"]); }
  if (config.language === "ts") {
    try { const req = createRequire(join(skill, "extract-ts", "package.json")); t.typescript = req("typescript").version; } catch { t.typescript = "unavailable"; }
  }
  return t;
}
function toolsFingerprint(config) {
  const files = ["build.mjs", "file-sources.mjs", "impact.mjs", "appedia.mjs", "dependencies.py", "go_workspace.py", "testing.mjs", "test-evidence.py", config.language === "go" ? "extract-go/main.go" : config.language === "python" ? "extract-python/extract.py" : "extract-ts/extract.mjs"];
  if (config.infra) files.push("extract-terraform/extract.py");
  return sha(JSON.stringify(files.map(f => [f, sha(readFileSync(join(skill, f)))])));
}
function extract(config, source) {
  mkdirSync(pending, { recursive: true });
  const codeOut = join(pending, "model.json"), rootArgs = ["--root", source];
  const srcArgs = config.src ? ["--src", config.src] : [];
  const excludeArgs = config.exclude ? ["--exclude", config.exclude] : [];
  if (config.language === "go") run("go", ["run", ".", "-root", source, "-source-root", repo, "-out", codeOut, ...(config.exclude ? ["-exclude", config.exclude] : [])], { cwd: join(skill, "extract-go"), env: { ...process.env, GOWORK: "off" } });
  else if (config.language === "ts") run("node", [join(skill, "extract-ts", "extract.mjs"), ...rootArgs, "--typescript-root", repo, ...srcArgs, "--out", codeOut, ...excludeArgs]);
  else {
    let py = config.python ? config.python.split(/\s+/) : ["python3"];
    run(py[0], [...py.slice(1), join(skill, "extract-python", "extract.py"), ...rootArgs, ...srcArgs, "--out", codeOut, ...excludeArgs]);
  }
  run("python3", [join(skill, "dependencies.py"), "--root", source, "--source-root", repo, "--lang", config.language, "--out", join(pending, "dependencies.json"), "--exclude", config.exclude || ""]);
  const authoredTests = existsSync(contentPath) ? readContent(contentPath).tests : null;
  const extraEvidence = [...new Set([...(authoredTests?.evidence || []).flatMap(e => e.files || [e.file]), ...(authoredTests?.captures || []).map(c => c.file)].filter(file => typeof file === "string" && existsSync(join(repo, file))))];
  run("python3", [join(skill, "test-evidence.py"), "--root", repo, "--out", join(pending, "test-evidence.json"), "--exclude", config.exclude || "", ...evidenceOptions, ...extraEvidence.flatMap(file => ["--file", file])]);
  const extracted = JSON.parse(readFileSync(codeOut, "utf8"));
  extracted.testFingerprints = { head: JSON.parse(readFileSync(join(pending, "test-evidence.json"), "utf8")).head.fingerprint };
  writeFileSync(codeOut, JSON.stringify(extracted) + "\n");
  const previousEvidence = join(out, "data", "test-evidence.json");
  if (existsSync(previousEvidence)) {
    const snapshotPath = join(pending, "test-evidence.json");
    const fresh = JSON.parse(readFileSync(snapshotPath, "utf8"));
    fresh.coverage = JSON.parse(readFileSync(previousEvidence, "utf8")).coverage || {};
    writeFileSync(snapshotPath, JSON.stringify(fresh, null, 2) + "\n");
  }
  if (config.infra) run("python3", [join(skill, "extract-terraform", "extract.py"), "--root", resolve(source, config.infra), "--out", join(pending, "infra.json")]);
  else rmSync(join(pending, "infra.json"), { force: true });
}
function settingChanges(current, previous) { return previous ? Object.keys(current).filter(k => current[k] !== previous[k]).map(k => ({ file: `settings:${k}`, status: "changed" })) : []; }
function writeReport(report) {
  writeFileSync(join(pending, "impact.json"), JSON.stringify(report, null, 2) + "\n");
  const lines = ["# Appedia update review", "", `${report.files.length} input changes, ${report.changes.length} model changes, ${report.items.length} review items.`, ""];
  if (report.items.length) {
    const groups = new Map();
    for (const item of report.items) {
      const kind = item.id.split(":")[0];
      groups.set(kind, (groups.get(kind) || 0) + 1);
    }
    const limit = 20;
    for (const [kind, count] of groups) lines.push(`- ${kind} (${count})`);
    lines.push("", "Full records and dispositions are in `impact.json`.", "");
    for (const item of report.items.slice(0, limit)) lines.push(`- \`${item.id}\` · ${item.reasons[0] || ""}`);
    if (report.items.length > limit) lines.push(`- ${report.items.length - limit} more items in \`impact.json\`.`);
  }
  if (report.legacy) lines.push("", "## Baseline limits", "", report.legacy);
  writeFileSync(join(pending, "impact.md"), lines.join("\n") + "\n");
}
function build() {
  const { code, infra } = loadModels();
  const candidate = JSON.parse(readFileSync(join(pending, "candidate.json"), "utf8"));
  const inventoryPath = join(pending, "repository-files.json");
  writeFileSync(inventoryPath, JSON.stringify(candidate.files) + "\n");
  const argv = [join(skill, "build.mjs"), "--repo", repo, "--file-inventory", inventoryPath, "--model", join(pending, "model.json"), "--content", contentPath, "--out", out];
  if (existsSync(join(pending, "dependencies.json"))) argv.push("--dependencies", join(pending, "dependencies.json"));
  if (args["test-evidence"]) argv.push("--test-evidence", resolve(args["test-evidence"]));
  else if (existsSync(join(pending, "test-evidence.json"))) argv.push("--test-evidence", join(pending, "test-evidence.json"));
  if (infra) argv.push("--infra-model", join(pending, "infra.json"));
  run("node", argv);
  const content = readContent(contentPath);
  writeFileSync(join(out, "data", "content-index.json"), JSON.stringify(makeIndex(content, code, infra), null, 2) + "\n");
}

if (args.action === "refresh-renderer") {
  if (!existsSync(join(out, "data", "model.js")) || !existsSync(contentPath)) fail(`no appedia found at ${out}`);
  const assets = join(skill, "..", "assets"), shellPath = join(assets, "shell.html");
  const content = readContent(contentPath), hasInfra = existsSync(join(out, "data", "infra.js"));
  let shell = readFileSync(shellPath, "utf8").replaceAll("{{TITLE}}", content.title || content.app + " Appedia").replaceAll("{{APP}}", content.app);
  if (hasInfra) shell = shell.replace('<script src="data/content.js"></script>', '<script src="data/content.js"></script>\n<script src="data/infra.js"></script>');
  writeFileSync(join(out, "index.html"), `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n${shell.replace("<header", "</head>\n<body>\n<header")}\n</body>\n</html>\n`);
  writeFileSync(join(out, "artifact.html"), shell);
  for (const f of ["appedia.js", "appedia.css", "tests.js", "tests.css"]) copyFileSync(join(assets, f), join(out, f));
  const modelPath = join(out, "data", "model.js");
  const model = loadJs(modelPath, "APPEDIA_MODEL");
  if (!model.fileSources) {
    const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
    const hashes = baseline?.version === 1 && !existsSync(join(pending, "candidate.json")) ? baseline.files : null;
    if (hashes && !model.repositoryFiles) model.repositoryFiles = Object.keys(hashes).sort();
    const repository = fileSources(repo, out, hashes ? model.repositoryFiles : [], hashes);
    // A legacy site with no recorded hashes can link to originals without importing newer contents.
    Object.assign(model, repository);
    writeFileSync(modelPath, `window.APPEDIA_MODEL = ${JSON.stringify(model)};\n`);
  }
  console.log(`renderer refreshed: ${out}`);
} else if (args.action === "prepare") {
  const cfg = settings();
  const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
  let previous;
  try { previous = JSON.parse(readFileSync(join(pending, "impact.json"), "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  mkdirSync(state, { recursive: true });
  const scratch = mkdtempSync(join(tmpdir(), "appedia-source-"));
  pending = mkdtempSync(join(state, "prepare-"));
  try {
    const tracked = trackedPaths(repo);
    const source = tracked ? join(scratch, basename(repo)) : repo;
    const initialInventory = sourceFiles(cfg);
    if (tracked) {
      mkdirSync(source);
      copyTracked(repo, source, tracked, [outputPrefix, "tmp/appediff"]);
      if (JSON.stringify(initialInventory) !== JSON.stringify(inventory(source, { snapshot: true, output: outputPrefix, exclude: cfg.exclude.split(",").map(s => s.trim()).filter(Boolean) }))) {
        throw new Error("application inputs changed while copying the snapshot; run prepare again");
      }
    }
    const createContent = !existsSync(contentPath);
    extract(cfg, source);
    const { code, infra } = loadModels();
    if (createContent) {
      mkdirSync(dirname(contentPath), { recursive: true });
      const template = readFileSync(join(skill, "..", "assets", "content.template.js"), "utf8");
      const app = (basename(code.module || repo) || "APP").toUpperCase();
      const title = (basename(code.module || repo) || "App").replace(/(^|[-_])([a-z])/g, (_, sep, c) => c.toUpperCase());
      writeFileSync(contentPath, template.replace('app: "<APP>"', `app: ${JSON.stringify(app)}`).replace('title: "<App> Appedia"', `title: ${JSON.stringify(title + " Appedia")}`).replace('language: "<go|python|typescript|javascript>"', `language: ${JSON.stringify(code.language)}`));
    }
    const oldModel = baseline ? JSON.parse(readFileSync(join(state, baseline.models.code), "utf8")) : existsSync(join(out, "data", "model.js")) ? loadJs(join(out, "data", "model.js"), "APPEDIA_MODEL") : null;
    const oldInfra = baseline?.models.infra ? JSON.parse(readFileSync(join(state, baseline.models.infra), "utf8")) : null;
    const currentInventory = sourceFiles(cfg);
    if (JSON.stringify(currentInventory) !== JSON.stringify(initialInventory)) throw new Error("application inputs changed during prepare; run prepare again");
    const files = baseline?.files ? inventoryDiff(baseline.files, currentInventory) : [];
    const index = makeIndex(readContent(contentPath), oldModel || code, oldInfra);
    const emptyModel = { packages: {}, relations: [], dataflow: [] };
    const report = oldModel ? makeImpact({ before: oldModel, after: code, index, fileChanges: files, infraBefore: oldInfra || (infra ? emptyModel : null), infraAfter: infra || (oldInfra ? emptyModel : null) }) : { version: 1, changes: [], files: [], items: [], legacy: "No prior model exists. This is an initial build, so the impact report has no prior behavior to compare." };
    for (const setting of settingChanges(cfg, baseline?.settings)) report.items.push({ id: `setting:${setting.file.slice(9)}`, reasons: [`extraction setting changed: ${setting.file.slice(9)}`], disposition: "pending", note: "" });
    const tools = toolsFingerprint(cfg);
    if (baseline && baseline.tools !== tools) report.items.push({ id: "tooling", reasons: ["extractor or build tooling changed since the accepted baseline"], disposition: "pending", note: "" });
    const versions = toolchain(cfg);
    if (baseline && JSON.stringify(baseline.toolchain) !== JSON.stringify(versions)) report.items.push({ id: "toolchain", reasons: ["runtime or diagram tool version changed since the accepted baseline"], disposition: "pending", note: "" });
    if (baseline && baseline.contentDigest !== sha(readFileSync(contentPath))) report.items.push({ id: "content", reasons: ["appedia content changed since the accepted baseline"], disposition: "pending", note: "" });
    if (!baseline && oldModel) report.legacy = "This appedia has no accepted input-file history or raw model. Symbol comparisons use its built model; the first accepted baseline will start complete provenance tracking.";
    const currentIndex = makeIndex(readContent(contentPath), code, infra);
    const evidence = JSON.parse(readFileSync(join(pending, "test-evidence.json"), "utf8")).head.files;
    const oldItems = new Map((previous?.items || []).map(item => [item.id, item]));
    for (const item of report.items) {
      const indexed = index.items.find(entry => item.id === entry.kind + ":" + entry.id);
      let inputs;
      if (indexed) {
        const current = currentIndex.items.find(entry => item.id === entry.kind + ":" + entry.id);
        const paths = [...new Set([...indexed.files, ...(current?.files || [])])].sort();
        inputs = [indexed.digest, paths.map(path => [path, currentInventory[path] ?? (Object.hasOwn(evidence, path) ? evidence[path].sha256 : null)])];
        // Relation changes have no source file in the impact report.
        if (item.reasons.some(reason => reason.includes(":relations"))) inputs.push(code.relations, infra?.relations);
      } else if (item.id.startsWith("uncovered:file:")) inputs = currentInventory[item.id.slice(15)];
      else if (item.id.startsWith("uncovered:")) {
        const ref = item.id.slice(10);
        const model = ref.startsWith("infra:") ? infra : code;
        const [pkg, ...symbol] = ref.replace(/^infra:/, "").split(".");
        const name = symbol.join(".");
        const data = model?.packages?.[pkg];
        inputs = name ? data?.types?.[name] || data?.funcs?.[name] || data?.methods?.[name] : data || [model?.relations, model?.dataflow];
      } else if (item.id.startsWith("setting:")) inputs = cfg[item.id.slice(8)];
      else if (item.id === "tooling") inputs = tools;
      else if (item.id === "toolchain") inputs = versions;
      else if (item.id === "content") inputs = sha(readFileSync(contentPath));
      item.reviewKey = sha(JSON.stringify([baseline?.acceptedAt, item.id, item.reasons, inputs]));
      const old = oldItems.get(item.id);
      if (old?.reviewKey === item.reviewKey && JSON.stringify(old.reasons) === JSON.stringify(item.reasons)
          && ["updated", "unchanged", "removed"].includes(old.disposition) && String(old.note || "").trim()) {
        item.disposition = old.disposition;
        item.note = old.note;
      }
    }
    writeFileSync(join(pending, "candidate.json"), JSON.stringify({ version: 1, settings: cfg, tools, toolchain: versions, files: currentInventory, modelDigest: sha(readFileSync(join(pending, "model.json"))), infraDigest: infra ? sha(readFileSync(join(pending, "infra.json"))) : null, reviewItemIds: report.items.map(x => x.id).sort(), git: gitInfo(repo), contentDigest: sha(readFileSync(contentPath)), preparedAt: new Date().toISOString() }, null, 2) + "\n");
    writeReport(report);
    const backup = mkdtempSync(join(state, "previous-prepare-"));
    const oldPending = join(backup, "pending");
    if (existsSync(pendingPath)) renameSync(pendingPath, oldPending);
    try {
      renameSync(pending, pendingPath);
    } catch (error) {
      if (existsSync(oldPending)) renameSync(oldPending, pendingPath);
      throw error;
    } finally {
      if (!existsSync(oldPending) || existsSync(pendingPath)) rmSync(backup, { recursive: true, force: true });
    }
    console.log(`prepared ${report.items.length} review item(s): ${join(pendingPath, "impact.md")}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(pending, { recursive: true, force: true });
  }
} else if (args.action === "rebuild") {
  if (!existsSync(join(pending, "candidate.json"))) fail("run --action prepare first");
  build();
  console.log(`rebuilt ${out}`);
} else {
  if (!existsSync(join(pending, "candidate.json"))) fail("run --action prepare first");
  if (!args.jsdom) fail("finalize requires --jsdom <directory containing jsdom>");
  const candidate = JSON.parse(readFileSync(join(pending, "candidate.json"), "utf8"));
  const report = JSON.parse(readFileSync(join(pending, "impact.json"), "utf8"));
  if (candidate.version !== 1 || report.version !== 1) fail("unsupported pending update format; run prepare again");
  if (JSON.stringify(candidate.reviewItemIds) !== JSON.stringify(report.items.map(x => x.id).sort())) fail("impact review items changed after prepare; run prepare again");
  const unresolved = report.items.filter(x => !["updated", "unchanged", "removed"].includes(x.disposition) || !String(x.note || "").trim());
  if (unresolved.length) fail(`${unresolved.length} review item(s) unresolved; set updated/unchanged/removed and add a note in ${join(pending, "impact.json")}`);
  if (JSON.stringify(candidate.files) !== JSON.stringify(sourceFiles(candidate.settings))) fail("application inputs changed after prepare; run prepare again");
  if (candidate.tools !== toolsFingerprint(candidate.settings) || JSON.stringify(candidate.toolchain) !== JSON.stringify(toolchain(candidate.settings))) fail("extractor, runtime or diagram tools changed after prepare; run prepare again");
  if (candidate.modelDigest !== sha(readFileSync(join(pending, "model.json"))) || (candidate.infraDigest && candidate.infraDigest !== sha(readFileSync(join(pending, "infra.json"))))) fail("pending extracted models changed after prepare; run prepare again");
  build();
  run("node", [join(skill, "smoke.mjs"), "--site", out, "--jsdom", args.jsdom, ...("require-coverage" in args ? ["--require-coverage"] : [])]);
  mkdirSync(state, { recursive: true });
  const { code, infra } = loadModels();
  writeFileSync(join(state, "baseline-model.json"), JSON.stringify(code) + "\n");
  if (infra) writeFileSync(join(state, "baseline-infra.json"), JSON.stringify(infra) + "\n"); else rmSync(join(state, "baseline-infra.json"), { force: true });
  const cfg = candidate.settings, manifest = { version: 1, settings: cfg, tools: candidate.tools, toolchain: candidate.toolchain, git: gitInfo(repo), files: candidate.files, contentDigest: sha(readFileSync(contentPath)), models: { code: "baseline-model.json", infra: infra ? "baseline-infra.json" : null }, acceptedAt: new Date().toISOString() };
  writeFileSync(baselinePath, JSON.stringify(manifest, null, 2) + "\n");
  rmSync(pending, { recursive: true, force: true });
  console.log(`baseline accepted: ${baselinePath}`);
}
