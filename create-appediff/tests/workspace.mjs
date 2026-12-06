import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), "appedia-workspace-test-"));
const repo = join(root, "orders");
const sourceSkill = resolve(here, "..");
const installed = join(repo, ".skills", basename(sourceSkill));
const scripts = join(installed, "scripts");
const diff = basename(sourceSkill) === "create-appediff";
const jsdom = process.argv[2];
const read = file => JSON.parse(readFileSync(file, "utf8"));
const run = (command, args, cwd = repo) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const git = (...args) => run("git", ["-c", "user.email=fixture@example.test", "-c", "user.name=Fixture", ...args]);
const coverage = ["--go-env", "PROJECT_PATH={module}", "--pre-test", "python3 generate.py"];
const suite = ["--repo", repo, "--lang", "go"];
try {
  cpSync(join(here, "fixtures", "go-workspace"), repo, { recursive: true });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "base");
  cpSync(sourceSkill, installed, { recursive: true, filter: path => !["node_modules", "__pycache__", "tests"].includes(basename(path)) });
  writeFileSync(join(repo, "scratch.go"), "package orders\nfunc Scratch() {}\n");
  writeFileSync(join(repo, "private notes.md"), "PRIVATE SCRATCH\n");
  const checkModel = model => {
    const packages = Object.values(model.packages);
    const orders = packages.find(pkg => pkg.importPath === "example.test/orders");
    const catalog = packages.find(pkg => pkg.importPath === "example.test/catalog");
    assert.ok(orders.imports.includes(catalog.id));
    assert.deepEqual(packages.map(pkg => pkg.path).sort(), [".", "lib"]);
    assert.equal(orders.funcs.Scratch, undefined);
  };
  if (diff) {
    const seed = join(repo, "docs", "appedia");
    mkdirSync(join(seed, "data"), { recursive: true });
    mkdirSync(join(seed, ".maintenance"));
    writeFileSync(join(seed, ".maintenance", "baseline.json"), JSON.stringify({ version: 1 }));
    writeFileSync(join(seed, "data", "content.js"), 'window.APPEDIA_CONTENT = { app: "ORDERS", packages: {} };\n');
    git("add", "docs");
    git("commit", "-qm", "add appedia");
    writeFileSync(join(repo, "lib", "price.go"), readFileSync(join(repo, "lib", "price.go"), "utf8").replace("return 7", "return 8"));
    const out = join(root, "diff");
    const prepared = spawnSync("node", [join(scripts, "appediff.mjs"), ...suite, "--out", out,
      "--base", "HEAD", "--head", "WORKTREE", "--collect-coverage", ...coverage, "--file-glob", "tests/**/*.bru"], { cwd: repo, encoding: "utf8" });
    assert.match(prepared.stdout, /content: seeded from .*docs\/appedia\/data\/content.js/, prepared.stderr);
    const work = join(out, ".work");
    const model = read(join(work, "model.json"));
    checkModel(model);
    assert.deepEqual(read(join(work, "files.json")).files.map(file => file.path), ["lib/price.go"]);
    const evidence = read(join(work, "test-evidence.json"));
    for (const side of ["base", "head"]) {
      assert.equal(evidence.coverage[side].result, "passed", prepared.stderr);
      assert.equal(evidence.coverage[side].fingerprint, evidence[side].fingerprint);
      assert.ok(evidence[side].files["tests/bruno/Read price.bru"]);
    }
    const content = {
      app: "ORDERS", language: "go", title: "Orders price",
      review: { title: "Price change", summary: "Updates [[lib.Price]].", door: "two-way", blast: "catalog" },
      packages: Object.fromEntries(Object.keys(model.packages).map(id => [id, { label: id, sub: "orders", role: "Calculates order prices." }])),
    };
    writeFileSync(join(out, "data", "content.js"), "window.APPEDIA_CONTENT = " + JSON.stringify(content) + ";\n");
    run("node", [join(scripts, "appediff.mjs"), ...suite, "--out", out, "--rebuild"]);
    run("node", [join(scripts, "smoke.mjs"), "--site", out, "--jsdom", jsdom, "--require-coverage"]);
  } else {
    const out = join(root, "appedia");
    const pending = join(out, ".maintenance", "pending");
    const prepare = () => run("node", [join(scripts, "appedia.mjs"), "--action", "prepare", ...suite, "--infra", "infra", "--out", out]);
    prepare();
    checkModel(read(join(pending, "model.json")));
    assert.equal(read(join(pending, "candidate.json")).files["private notes.md"], undefined);
    const deps = read(join(pending, "dependencies.json")).dependencies;
    assert.ok(deps.some(row => row.name === "example.test/labels" && row.manifest === "lib/go.mod" && row.paths.includes("lib/price.go")));
    const evidence = join(root, "coverage.json");
    run("python3", [join(scripts, "test-evidence.py"), "--root", repo, "--out", evidence, "--run-go-coverage", ...coverage]);
    assert.ok(!existsSync(join(repo, "lib", "mock")));
    assert.equal(read(evidence).coverage.head.fingerprint, read(join(pending, "model.json")).testFingerprints.head);
    run("node", [join(scripts, "appedia.mjs"), "--action", "finalize", ...suite, "--out", out, "--jsdom", jsdom,
      "--test-evidence", evidence, "--require-coverage"]);
    for (const file of ["baseline-model.json", "baseline-infra.json"]) assert.ok(readFileSync(join(out, ".maintenance", file), "utf8").endsWith("\n"));
    const tracked = join(repo, "lib", "price.go");
    writeFileSync(tracked, readFileSync(tracked, "utf8").replace("return 7", "return 8"));
    prepare();
    const reportPath = join(pending, "impact.json");
    const report = read(reportPath);
    const item = report.items.find(item => item.id === "uncovered:file:lib/price.go");
    assert.ok(item);
    item.disposition = "unchanged";
    item.note = "Checked the price change.";
    writeFileSync(reportPath, JSON.stringify(report));
    writeFileSync(join(repo, "staged.md"), "Included\n");
    git("add", "staged.md");
    prepare();
    assert.equal(read(reportPath).items.find(entry => entry.id === item.id).note, item.note);
    assert.ok(read(join(pending, "candidate.json")).files["staged.md"]);
    writeFileSync(tracked, readFileSync(tracked, "utf8").replace("return 8", "return 9"));
    prepare();
    assert.equal(read(reportPath).items.find(entry => entry.id === item.id).disposition, "pending");
    const failed = join(root, "failed.json");
    const result = spawnSync("python3", [join(scripts, "test-evidence.py"), "--root", repo, "--out", failed, "--run-go-coverage",
      "--pre-test", "python3 -c \"from pathlib import Path; Path('order.go').write_text('changed')\""], { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /source changed during coverage execution: order.go/);
    assert.ok(!existsSync(failed));
    const failedSetup = spawnSync("python3", [join(scripts, "test-evidence.py"), "--root", repo, "--out", failed,
      "--run-go-coverage", "--pre-test", "python3 -c 'raise SystemExit(4)'"], { cwd: repo, encoding: "utf8" });
    assert.equal(failedSetup.status, 4);
    assert.equal(read(failed).coverage.head.result, "failed");
  }
  const onlyMembers = join(root, "workspace-only");
  cpSync(join(here, "fixtures", "go-workspace"), onlyMembers, { recursive: true });
  rmSync(join(onlyMembers, "go.mod"));
  writeFileSync(join(onlyMembers, "go.work"), `go 1.22.0\nuse ${JSON.stringify(join(onlyMembers, "lib"))}\n`);
  const workspaceModel = join(root, "workspace-model.json");
  execFileSync("go", ["run", ".", "-root", onlyMembers, "-out", workspaceModel], {
    cwd: join(scripts, "extract-go"), env: { ...process.env, GOWORK: "off" }, encoding: "utf8"
  });
  assert.deepEqual(Object.values(read(workspaceModel).packages).map(pkg => pkg.importPath), ["example.test/catalog"]);
  console.log("Go workspace extraction, snapshots and coverage passed.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
