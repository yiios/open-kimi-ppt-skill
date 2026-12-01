import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(projectRoot, "bin", "open-kimi-ppt-skill.js");

function filesBelow(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...filesBelow(full));
    else out.push(full);
  }
  return out;
}

function runCli(args, env = process.env) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env,
  });
}

test("installs the packaged skill into a custom skills directory", () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-ppt-test-"));
  const target = join(root, "skills");

  try {
    const result = runCli(["install", "--target", target]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(target, "open-kimi-ppt", "SKILL.md")), true);
    assert.equal(existsSync(join(target, "open-kimi-ppt", "scripts", "export_pptx.py")), true);
    assert.equal(existsSync(join(target, "open-kimi-ppt", "bin", "open-kimi-ppt-skill.js")), true);
    assert.equal(existsSync(join(target, "open-kimi-ppt", "lib", "pptx", "converter.mjs")), true);
    assert.equal(existsSync(join(target, "open-kimi-ppt", "node_modules", "yaml")), true);
    assert.equal(existsSync(join(target, "open-kimi-ppt", "node_modules", "pptxgenjs")), false);
    assert.equal(
      existsSync(join(target, "open-kimi-ppt", "scripts", "local-export", "pptd_wasm_bg.wasm")),
      true,
    );
    assert.equal(
      existsSync(join(target, "open-kimi-ppt", "editor", "index.html")),
      true,
    );
    assert.equal(existsSync(join(target, "open-kimi-ppt", "_user_meta.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installs into ~/.agents/skills when no target is provided (non-interactive)", () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-ppt-test-"));

  try {
    const result = runCli([], { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: undefined });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(root, ".agents", "skills", "open-kimi-ppt", "SKILL.md")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("supports -y for non-interactive default install", () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-ppt-test-"));

  try {
    const result = runCli(["install", "-y"], {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      CODEX_HOME: undefined,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(root, ".agents", "skills", "open-kimi-ppt", "SKILL.md")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installs into multiple --target directories", () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-ppt-test-"));
  const first = join(root, "codex", "skills");
  const second = join(root, "claude", "skills");

  try {
    const result = runCli(["install", "--target", first, "--target", second]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(first, "open-kimi-ppt", "SKILL.md")), true);
    assert.equal(existsSync(join(second, "open-kimi-ppt", "SKILL.md")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--all installs into detected agent directories and skips missing ones", () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-ppt-test-"));

  try {
    mkdirSync(join(root, ".agents"), { recursive: true });
    mkdirSync(join(root, ".codex"), { recursive: true });
    mkdirSync(join(root, ".claude"), { recursive: true });

    const result = runCli(["install", "--all"], {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      CODEX_HOME: undefined,
    });
    assert.equal(result.status, 0, result.stderr);

    for (const relative of [[".agents", "skills"], [".codex", "skills"], [".claude", "skills"]]) {
      assert.equal(
        existsSync(join(root, ...relative, "open-kimi-ppt", "SKILL.md")),
        true,
        relative.join("/"),
      );
    }
    for (const missing of [".cursor", ".workbuddy"]) {
      assert.equal(existsSync(join(root, missing)), false, missing);
    }
    assert.match(result.stdout, /Skipped .*\.cursor/);
    assert.match(result.stdout, /Skipped .*\.workbuddy/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--all warns and installs nothing when no agent directory exists", () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-ppt-test-"));

  try {
    const result = runCli(["install", "--all"], {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      CODEX_HOME: undefined,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(root, ".agents")), false);
    assert.match(result.stderr, /No known agent directories found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("overwrites an existing installation by default", () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-ppt-test-"));
  const target = join(root, "skills");
  const skillFile = join(target, "open-kimi-ppt", "SKILL.md");

  try {
    assert.equal(runCli(["--target", target]).status, 0);
    writeFileSync(skillFile, "modified", "utf8");

    const result = runCli(["--target", target]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Updated open-kimi-ppt/);
    assert.match(readFileSync(skillFile, "utf8"), /^---\nname: open-kimi-ppt/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("accepts legacy --force without changing overwrite behavior", () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-ppt-test-"));
  const target = join(root, "skills");

  try {
    assert.equal(runCli(["--target", target]).status, 0);
    const result = runCli(["--target", target, "--force"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Updated open-kimi-ppt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("help documents interactive install and -y for agents", () => {
  const result = runCli(["install", "--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /space select/);
  assert.match(result.stdout, /-y, --yes/);
  assert.match(result.stdout, /--all/);
  assert.match(result.stdout, /npx open-kimi-ppt-skill@latest install -y/);
});

test("-h shows help", () => {
  const result = runCli(["-h"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage:/);
  assert.match(result.stdout, /-h, --help/);
  assert.match(result.stdout, /-V, --version/);
});

test("--version and -V print the package version", () => {
  const { version } = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
  for (const args of [["--version"], ["-V"], ["serve", "--version"]]) {
    const result = runCli(args);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout.trim(), version);
  }
});

test("install works when runtime dependencies are hoisted into a parent node_modules and strips __pycache__/*.pyc", () => {
  const root = mkdtempSync(join(tmpdir(), "open-kimi-hoisted-"));
  try {
    const hoistedModules = join(root, "node_modules");
    const pkgDir = join(hoistedModules, "open-kimi-ppt-skill");
    mkdirSync(pkgDir, { recursive: true });

    // Hoist all runtime dependencies to parent node_modules (like npx / npm workspaces)
    const pkgMeta = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
    for (const dep of Object.keys(pkgMeta.dependencies || {})) {
      const targetDep = join(hoistedModules, dep);
      mkdirSync(dirname(targetDep), { recursive: true });
      symlinkSync(join(projectRoot, "node_modules", dep), targetDep, "dir");
    }

    // Copy package contents WITHOUT a nested node_modules inside open-kimi-ppt-skill
    cpSync(join(projectRoot, "package.json"), join(pkgDir, "package.json"));
    cpSync(join(projectRoot, "bin"), join(pkgDir, "bin"), { recursive: true });
    cpSync(join(projectRoot, "lib"), join(pkgDir, "lib"), { recursive: true });
    cpSync(join(projectRoot, "skills"), join(pkgDir, "skills"), { recursive: true });
    symlinkSync(join(projectRoot, "editor"), join(pkgDir, "editor"), "dir");
    assert.equal(existsSync(join(pkgDir, "node_modules")), false);

    // Plant synthetic __pycache__ / .pyc / .pyo files to confirm install strips them
    const pycache = join(pkgDir, "skills", "open-kimi-ppt", "scripts", "__pycache__");
    mkdirSync(pycache, { recursive: true });
    writeFileSync(join(pycache, "export_pptx.cpython-312.pyc"), "fake-pyc");
    writeFileSync(join(pkgDir, "skills", "open-kimi-ppt", "scripts", "stray.pyo"), "fake-pyo");

    const target = join(root, "installed-skills");
    const hoistedCli = join(pkgDir, "bin", "open-kimi-ppt-skill.js");
    const installRes = spawnSync(process.execPath, [hoistedCli, "install", "--target", target], {
      encoding: "utf8",
    });
    assert.equal(installRes.status, 0, `${installRes.stdout}\n${installRes.stderr}`);

    const installedRoot = join(target, "open-kimi-ppt");
    for (const dep of Object.keys(pkgMeta.dependencies || {})) {
      assert.equal(existsSync(join(installedRoot, "node_modules", dep, "package.json")), true, dep);
    }

    // Ensure zero __pycache__ / .pyc / .pyo in installed skill tree
    const installedFiles = filesBelow(installedRoot);
    const leaked = installedFiles.filter((p) => /__pycache__|\.py[co]$/.test(p));
    assert.deepEqual(leaked, []);

    // Confirm standalone installed CLI executes check cleanly with zero external node_modules
    const minimalFixture = join(projectRoot, "skills", "open-kimi-ppt", "tests", "fixtures", "minimal");
    const standaloneCheck = spawnSync(
      process.execPath,
      [join(installedRoot, "bin", "open-kimi-ppt-skill.js"), "check", minimalFixture],
      { encoding: "utf8" },
    );
    assert.equal(standaloneCheck.status, 0, `${standaloneCheck.stdout}\n${standaloneCheck.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("npm pack --dry-run excludes __pycache__/*.pyc/*.pyo and *-legacy-*.js", () => {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npmCmd, ["pack", "--dry-run"], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.doesNotMatch(combined, /__pycache__|\.pyc\b|\.pyo\b/);
  assert.doesNotMatch(combined, /-legacy-[^/\s]+\.js\b/);
  assert.match(combined, /bin\/open-kimi-ppt-skill\.js/);
});

test("CLI exposes unified check, convert, export, screenshot/images, and surgical subcommands", () => {
  for (const cmd of ["check", "convert", "export", "screenshot", "images", "surgical"]) {
    const res = runCli([cmd, "--help"]);
    assert.equal(res.status, 0, `${cmd}: ${res.stderr}`);
    assert.match(res.stdout, /Usage:/);
  }

  // surgical prep human-readable default vs --json + surgical verify --self
  const exampleDeck = join(projectRoot, "example", "yu7-ppt", "yu7.pptx");
  const human = runCli(["surgical", "prep", exampleDeck, "--slide", "1"]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /Slides: 8/);
  assert.match(human.stdout, /── Slide 1 \(ppt\/slides\/slide1\.xml\) ──/);
  assert.match(human.stdout, /s1#p1/);

  const jsonRes = runCli(["surgical", "prep", exampleDeck, "--slide", "1", "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.slides.length, 1);
  assert.equal(parsed.slides[0].number, 1);

  const selfRes = runCli(["surgical", "verify", "--self", exampleDeck]);
  assert.equal(selfRes.status, 0, selfRes.stderr);
  assert.equal(JSON.parse(selfRes.stdout).ok, true);
});
