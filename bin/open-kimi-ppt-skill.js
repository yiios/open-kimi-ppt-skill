#!/usr/bin/env node

import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import { startEditorServer } from "../lib/editor-server.js";
import { checkPptd, formatIssues, parsePageSpec } from "../lib/pptd/checker.mjs";
import { convertPptx } from "../lib/pptx/converter.mjs";
import { editPptx, prepPptx, verifyPptx } from "../lib/pptx/surgical.mjs";
import { exportPptx } from "../lib/pptx/exporter.mjs";

const SKILL_NAME = "open-kimi-ppt";
const MIN_NODE_MAJOR = 18;
const packageRequire = createRequire(import.meta.url);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDirectory = join(packageRoot, "skills", SKILL_NAME);
const packageVersion = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;

const KNOWN_TARGETS = [
  { id: "agents", label: "Shared / default", relative: [".agents", "skills"] },
  { id: "codex", label: "Codex", relative: [".codex", "skills"] },
  { id: "claude", label: "Claude Code", relative: [".claude", "skills"] },
  { id: "cursor", label: "Cursor", relative: [".cursor", "skills"] },
  { id: "workbuddy", label: "WorkBuddy", relative: [".workbuddy", "skills"] },
];

function assertNodeVersion() {
  const major = Number.parseInt(process.versions.node.split(".")[0], 10);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new Error(
      `Node.js ${MIN_NODE_MAJOR}+ is required; found ${process.version}. Install from https://nodejs.org`,
    );
  }
}

function printHelp(command) {
  if (command === "check") {
    console.log(`Validate a PPTD project.

Usage:
  open-kimi-ppt-skill check <dirPath> [options]
  open-kimi-ppt-skill check -i <dirPath> [options]

Options:
  -i, --input <dirPath>       PPTD directory or manifest
  -p, --page <spec>           Pages to check: all, 1, 1,3, 2-5
  -s, --severity <spec>       all, error, warning, or comma-separated issue types
  --level <level>             keep (default) or auto
  --text-overflow-width-ratio <n>
  --text-overflow-height-ratio <n>
  --text-overflow-min-overflow-px <n>
  -h, --help                  Show this help
  -V, --version               Show version
`);
    return;
  }

  if (command === "convert") {
    console.log(`Convert a PPTX file to a PPTD project.

Usage:
  open-kimi-ppt-skill convert <file.pptx> [-o <outputDir>]

Options:
  -o, --output <dir>  Output directory (default: next to input)
  -h, --help          Show this help
  -V, --version       Show version
`);
    return;
  }

  if (command === "export") {
    console.log(`Export a PPTD project to PPTX using the local WASM writer (or offline browser bridge).

Usage:
  open-kimi-ppt-skill export <dirOr.pptd> [-o <output.pptx>] [options]

Options:
  -o, --output <file>        Output PPTX path
  --transition <fade|none>   Slide transition (default: fade)
  --embed-fonts              Embed local/custom fonts as EOT (default)
  --no-embed-fonts           Disable font embedding
  --browser                  Force local offline browser renderer
  --force                    Replace an existing output file
  -h, --help                 Show this help
  -V, --version              Show version
`);
    return;
  }

  if (command === "screenshot") {
    console.log(`Render PPTD or PPTX slides to images and an optional QA overview sheet.

Usage:
  open-kimi-ppt-skill screenshot <dirOr.pptdOr.pptx> [options]
  open-kimi-ppt-skill images <dirOr.pptdOr.pptx> [options]

Options:
  -o, --output <dir>         Output directory (default: <project>/.qa-images)
  -p, --page, --pages <spec> Pages to render: all, 1, 1,3, 2-5
  --format <png|jpg>         Image format (default: png)
  --scale <n>                Render scale factor (default: 2)
  --no-overview              Skip stitching overview.jpg
  --compare <refDir>         Reference screenshot directory for pixel diffing
  --threshold <n>            Pixel diff threshold (default: 0.02)
  --diff-out <dir>           Output directory for diff images
  --force                    Replace an existing output directory
  -h, --help                 Show this help
  -V, --version              Show version
`);
    return;
  }

  if (command === "surgical") {
    console.log(`Inspect and edit a PPTX in place without rewriting unrelated parts.

Usage:
  open-kimi-ppt-skill surgical prep <file.pptx> [--slide N] [--json]
  open-kimi-ppt-skill surgical edit <file.pptx> --ops <ops.json> [--dry-run] [-o/--out <output.pptx>] [--merge-candidate]
  open-kimi-ppt-skill surgical verify --self <file.pptx>
  open-kimi-ppt-skill surgical verify --before <old.pptx> --after <new.pptx> [--manifest <file.verify.json>]

Options:
  -h, --help     Show this help
  -V, --version  Show version
`);
    return;
  }

  if (command === "serve") {
    console.log(`Start the local PPTD editor and exporter.

Usage:
  open-kimi-ppt-skill serve [options]

Options:
  --port <number>  HTTP port (default: 55173)
  --open           Open the editor in the default browser
  -h, --help       Show this help
  -V, --version    Show version
`);
    return;
  }

  console.log(`Install ${SKILL_NAME} for your AI coding agent or run the local PPTD/PPTX toolchain.

Usage:
  open-kimi-ppt-skill [install] [options]
  open-kimi-ppt-skill serve [options]
  open-kimi-ppt-skill check <dirPath> [options]
  open-kimi-ppt-skill convert <file.pptx> [options]
  open-kimi-ppt-skill export <dirOr.pptd> [options]
  open-kimi-ppt-skill screenshot <dirOr.pptdOr.pptx> [options]
  open-kimi-ppt-skill surgical <prep|edit|verify> [options]

Install options:
  --target <directory>  Skills directory (repeatable)
  -y, --yes             Non-interactive; install to ~/.agents/skills when no --target
  --all                 Install to all detected agent skill directories
                        (agents whose home directory is missing are skipped)
  -h, --help            Show this help
  -V, --version         Show version

In an interactive terminal (no --target / --yes / --all), a checklist is shown:
  ↑/↓ move  space select  a all  enter confirm

For agents / CI, prefer:
  npx open-kimi-ppt-skill@latest install -y

Re-running install replaces an existing open-kimi-ppt installation.
Run "open-kimi-ppt-skill <command> --help" for subcommand options.
`);
}

function printVersion() {
  console.log(packageVersion);
}

function parseArguments(arguments_) {
  const args = [...arguments_];
  const rawCommand = ["install", "serve", "check", "convert", "export", "screenshot", "images", "surgical"].includes(args[0])
    ? args.shift()
    : "install";
  const command = rawCommand === "images" ? "screenshot" : rawCommand;
  const options = command === "serve"
    ? { command, open: false, port: 55173 }
    : command === "check"
      ? { command, input: null, pages: null, severity: "all", level: "keep" }
      : command === "convert"
        ? { command, input: null, output: null }
        : command === "export"
          ? { command, input: null, output: null, transition: "fade", embedFonts: true, browser: false, force: false }
          : command === "screenshot"
            ? { command, input: null, output: null, pages: null, format: "png", scale: 2, overview: true, compare: null, threshold: 0.02, diffOut: null, force: false }
            : command === "surgical"
              ? {
                  command,
                  action: null,
                  input: null,
                  ops: null,
                  output: null,
                  dryRun: false,
                  mergeCandidate: false,
                  json: false,
                  slide: null,
                  self: null,
                  selfFlag: false,
                  before: null,
                  after: null,
                  manifest: null,
                }
              : { command, targets: [], yes: false, all: false };

  while (args.length > 0) {
    const argument = args.shift();

    // Accepted for backward compatibility; install always overwrites.
    if (command === "install" && argument === "--force") {
      continue;
    }

    if (command === "install" && (argument === "-y" || argument === "--yes")) {
      options.yes = true;
      continue;
    }

    if (command === "install" && argument === "--all") {
      options.all = true;
      continue;
    }

    if (command === "install" && argument === "--target") {
      const target = args.shift();
      if (!target || target.startsWith("-")) {
        throw new Error("--target requires a directory");
      }
      options.targets.push(resolve(target));
      continue;
    }

    if (command === "check" && (argument === "-i" || argument === "--input")) {
      const value = args.shift();
      if (!value || value.startsWith("-")) throw new Error("--input requires a directory");
      options.input = resolve(value);
      continue;
    }

    if (command === "check" && (argument === "-p" || argument === "--page" || argument === "--pages")) {
      const value = args.shift();
      if (!value || value.startsWith("-")) throw new Error("--page requires a page specification");
      options.pages = value;
      continue;
    }

    if (command === "check" && (argument === "-s" || argument === "--severity")) {
      const value = args.shift();
      if (!value || value.startsWith("-")) throw new Error("--severity requires a value");
      options.severity = value;
      continue;
    }

    if (command === "check" && argument === "--level") {
      const value = args.shift();
      if (!["keep", "auto"].includes(value)) throw new Error('--level must be "keep" or "auto"');
      options.level = value;
      continue;
    }

    if (command === "check" && ["--text-overflow-width-ratio", "--text-overflow-height-ratio", "--text-overflow-min-overflow-px"].includes(argument)) {
      const value = Number(args.shift());
      if (!Number.isFinite(value) || value < 0) throw new Error(`${argument} requires a non-negative number`);
      options[argument.slice(2)] = value;
      continue;
    }

    if (command === "convert" && (argument === "-o" || argument === "--output")) {
      const value = args.shift();
      if (!value || value.startsWith("-")) throw new Error("--output requires a directory");
      options.output = resolve(value);
      continue;
    }

    if (command === "export" && (argument === "-o" || argument === "--output")) {
      const value = args.shift();
      if (!value || value.startsWith("-")) throw new Error("--output requires a file");
      options.output = resolve(value);
      continue;
    }

    if (command === "export" && argument === "--transition") {
      const value = args.shift();
      if (!["fade", "none"].includes(value)) throw new Error("--transition must be fade or none");
      options.transition = value;
      continue;
    }

    if (command === "export" && argument === "--embed-fonts") {
      options.embedFonts = true;
      continue;
    }

    if (command === "export" && argument === "--no-embed-fonts") {
      options.embedFonts = false;
      continue;
    }

    if (command === "export" && argument === "--browser") {
      options.browser = true;
      continue;
    }

    if (command === "export" && argument === "--force") {
      options.force = true;
      continue;
    }

    if (command === "screenshot" && (argument === "-o" || argument === "--output")) {
      const value = args.shift();
      if (!value || value.startsWith("-")) throw new Error("--output requires a directory");
      options.output = resolve(value);
      continue;
    }

    if (command === "screenshot" && (argument === "-p" || argument === "--page" || argument === "--pages")) {
      const value = args.shift();
      if (!value || value.startsWith("-")) throw new Error("--page requires a page specification");
      options.pages = value;
      continue;
    }

    if (command === "screenshot" && argument === "--format") {
      const value = (args.shift() || "").toLowerCase();
      if (!["png", "jpg", "jpeg"].includes(value)) throw new Error("--format must be png or jpg");
      options.format = value === "jpeg" ? "jpg" : value;
      continue;
    }

    if (command === "screenshot" && argument === "--scale") {
      const value = Number(args.shift());
      if (!Number.isFinite(value) || value <= 0) throw new Error("--scale requires a positive number");
      options.scale = value;
      continue;
    }

    if (command === "screenshot" && argument === "--no-overview") {
      options.overview = false;
      continue;
    }

    if (command === "screenshot" && argument === "--overview") {
      options.overview = true;
      continue;
    }

    if (command === "screenshot" && argument === "--compare") {
      const value = args.shift();
      if (!value || value.startsWith("-")) throw new Error("--compare requires a directory");
      options.compare = resolve(value);
      continue;
    }

    if (command === "screenshot" && argument === "--threshold") {
      const value = Number(args.shift());
      if (!Number.isFinite(value) || value < 0) throw new Error("--threshold requires a non-negative number");
      options.threshold = value;
      continue;
    }

    if (command === "screenshot" && argument === "--diff-out") {
      const value = args.shift();
      if (!value || value.startsWith("-")) throw new Error("--diff-out requires a directory");
      options.diffOut = resolve(value);
      continue;
    }

    if (command === "screenshot" && argument === "--force") {
      options.force = true;
      continue;
    }

    if (command === "surgical") {
      if (!options.action && !argument.startsWith("-")) {
        options.action = argument;
        continue;
      }
      if (argument === "--ops") {
        const value = args.shift();
        if (!value || value.startsWith("-")) throw new Error("--ops requires a JSON file");
        options.ops = resolve(value);
        continue;
      }
      if (argument === "-o" || argument === "--out" || argument === "--output") {
        const value = args.shift();
        if (!value || value.startsWith("-")) throw new Error("--output requires a file");
        options.output = resolve(value);
        continue;
      }
      if (argument === "--dry-run") {
        options.dryRun = true;
        continue;
      }
      if (argument === "--merge-candidate") {
        options.mergeCandidate = true;
        continue;
      }
      if (argument === "--json") {
        options.json = true;
        continue;
      }
      if (argument === "--slide") {
        const value = Number(args.shift());
        if (!Number.isInteger(value) || value < 1) throw new Error("--slide requires a positive integer");
        options.slide = value;
        continue;
      }
      if (argument === "--self") {
        if (args.length > 0 && !args[0].startsWith("-")) {
          options.self = resolve(args.shift());
        } else {
          options.selfFlag = true;
        }
        continue;
      }
      if (argument === "--before" || argument === "--after" || argument === "--manifest") {
        const value = args.shift();
        if (!value || value.startsWith("-")) throw new Error(`${argument} requires a file`);
        options[argument.slice(2)] = resolve(value);
        continue;
      }
    }

    if ((command === "check" || command === "convert" || command === "export" || command === "screenshot") && !argument.startsWith("-") && !options.input) {
      options.input = resolve(argument);
      continue;
    }

    if (command === "surgical" && options.action && !argument.startsWith("-") && !options.input) {
      options.input = resolve(argument);
      continue;
    }

    if (command === "serve" && argument === "--port") {
      const port = Number(args.shift());
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new Error("--port must be an integer between 1 and 65535");
      }
      options.port = port;
      continue;
    }

    if (command === "serve" && argument === "--open") {
      options.open = true;
      continue;
    }

    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }

    if (argument === "--version" || argument === "-V") {
      options.version = true;
      continue;
    }

    throw new Error(`unknown argument: ${argument}`);
  }

  return options;
}

function openBrowser(url) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", (error) => console.warn(`Could not open the browser: ${error.message}`));
  child.unref();
}

function defaultSkillsDirectory() {
  return join(homedir(), ".agents", "skills");
}

function knownTargetDirectories() {
  const home = homedir();
  return KNOWN_TARGETS.map((entry) => ({
    ...entry,
    directory: join(home, ...entry.relative),
  }));
}

function displayPath(absolutePath) {
  const home = homedir();
  const normalized = absolutePath.split(sep).join("/");
  const homeNormalized = home.split(sep).join("/");
  if (normalized === homeNormalized || normalized.startsWith(`${homeNormalized}/`)) {
    return `~${normalized.slice(homeNormalized.length)}`;
  }
  return absolutePath;
}

function isInteractiveInstall() {
  return Boolean(input.isTTY && output.isTTY);
}

function uniqueDirectories(directories) {
  const seen = new Set();
  const unique = [];
  for (const directory of directories) {
    const key = resolve(directory);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  return unique;
}

async function promptInstallTargets() {
  const choices = knownTargetDirectories();
  const selected = new Set([0]);
  let cursor = 0;
  // title + help + one line per choice (must match what render() writes)
  const lines = choices.length + 2;

  const writeLine = (text) => {
    output.write(`\u001b[2K${text}\n`);
  };

  const render = (initial = false) => {
    if (!initial) {
      output.write(`\u001b[${lines}A`);
    }
    writeLine("Install open-kimi-ppt to which skills directories?");
    writeLine("↑/↓ move · space select · a all · enter confirm · ctrl+c cancel");
    for (const [index, choice] of choices.entries()) {
      const pointer = index === cursor ? "❯" : " ";
      const mark = selected.has(index) ? "◉" : "◯";
      const installed = existsSync(join(choice.directory, SKILL_NAME, "SKILL.md"))
        ? " (installed)"
        : "";
      writeLine(
        `${pointer}${mark} ${displayPath(choice.directory).padEnd(28)} ${choice.label}${installed}`,
      );
    }
  };

  return new Promise((resolvePromise, reject) => {
    if (typeof input.setRawMode !== "function") {
      resolvePromise([defaultSkillsDirectory()]);
      return;
    }

    render(true);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");

    const cleanup = () => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
    };

    const onData = (key) => {
      if (key === "\u0003") {
        cleanup();
        output.write("\n");
        reject(new Error("install cancelled"));
        return;
      }

      if (key === "\u001b[A" || key === "k") {
        cursor = (cursor - 1 + choices.length) % choices.length;
        render();
        return;
      }

      if (key === "\u001b[B" || key === "j") {
        cursor = (cursor + 1) % choices.length;
        render();
        return;
      }

      if (key === " ") {
        if (selected.has(cursor)) selected.delete(cursor);
        else selected.add(cursor);
        render();
        return;
      }

      if (key === "a" || key === "A") {
        if (selected.size === choices.length) selected.clear();
        else for (let index = 0; index < choices.length; index += 1) selected.add(index);
        render();
        return;
      }

      if (key === "\r" || key === "\n") {
        if (selected.size === 0) {
          output.write("\u0007");
          return;
        }
        cleanup();
        output.write("\n");
        resolvePromise([...selected].sort((a, b) => a - b).map((index) => choices[index].directory));
      }
    };

    input.on("data", onData);
  });
}

function detectedTargetDirectories() {
  const home = homedir();
  const detected = [];
  const skipped = [];
  for (const entry of knownTargetDirectories()) {
    if (existsSync(join(home, entry.relative[0]))) detected.push(entry);
    else skipped.push(entry);
  }
  return { detected, skipped };
}

async function resolveInstallTargets(options) {
  if (options.targets.length > 0) {
    return uniqueDirectories(options.targets);
  }

  if (options.all) {
    const { detected, skipped } = detectedTargetDirectories();
    for (const entry of skipped) {
      console.log(`Skipped ${entry.directory} (${entry.label} not found)`);
    }
    if (detected.length === 0) {
      console.warn(
        "No known agent directories found; nothing installed. Use -y for ~/.agents/skills or --target <directory>.",
      );
    }
    return uniqueDirectories(detected.map((entry) => entry.directory));
  }

  if (options.yes || !isInteractiveInstall()) {
    return [defaultSkillsDirectory()];
  }

  return promptInstallTargets();
}

const CANONICAL_WASM = join(
  packageRoot,
  "editor",
  "neo-ppt",
  "assets",
  "pptd_wasm_bg-DPPWdROu.wasm",
);

function shouldCopyInstallEntry(source) {
  const name = basename(source);
  if (name === ".DS_Store" || name === "_user_meta.json" || name === "__pycache__") {
    return false;
  }
  if (name.endsWith(".pyc") || name.endsWith(".pyo")) {
    return false;
  }
  return true;
}

function resolveDependencyDirectory(dependency) {
  try {
    return realpathSync(dirname(packageRequire.resolve(`${dependency}/package.json`)));
  } catch {
    const localFallback = join(packageRoot, "node_modules", dependency);
    if (existsSync(localFallback)) return realpathSync(localFallback);
    throw new Error(`packaged runtime dependency is missing: ${dependency}`);
  }
}

function formatSurgicalPrep(result) {
  const lines = [];
  const slideCount = result.census?.["ppt/slides/"] ?? result.slides.length;
  lines.push(`Slides: ${slideCount}`);
  const censusEntries = Object.entries(result.census || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => `${key}${count}`);
  lines.push(`Parts: ${censusEntries.length ? censusEntries.join(", ") : "(none)"}`);
  if (Array.isArray(result.addins) && result.addins.length > 0) {
    lines.push(
      `⚠️ Detected add-ins / extensions: ${result.addins.join(", ")} — PPTD cannot preserve these; do NOT convert to PPTD for text edits, use surgical edit in place.`,
    );
  }
  for (const slide of result.slides) {
    lines.push("");
    lines.push(`── Slide ${slide.number} (${slide.part}) ──`);
    for (const para of slide.paragraphs) {
      if (para.text.trim() === "") continue;
      const shape = para.shape ? ` [${para.shape}]` : "";
      const tags = [
        para.in_table ? " {table}" : "",
        para.has_field ? " {auto-field}" : "",
        para.lines > 1 ? ` {${para.lines} lines}` : "",
      ].join("");
      const rendered = para.text.replaceAll("\n", " ⏎ ");
      lines.push(`  ${para.id}${shape}${tags}  ${rendered}`);
    }
  }
  return lines.join("\n");
}

function installSkillTo(skillsDirectory) {
  if (!existsSync(join(sourceDirectory, "SKILL.md"))) {
    throw new Error(`packaged skill is incomplete: ${sourceDirectory}`);
  }
  if (!existsSync(CANONICAL_WASM)) {
    throw new Error(`packaged patched WASM is missing: ${CANONICAL_WASM}`);
  }

  const destination = join(skillsDirectory, SKILL_NAME);
  const replaced = existsSync(destination);

  mkdirSync(skillsDirectory, { recursive: true });
  const stagingRoot = mkdtempSync(join(skillsDirectory, `.${SKILL_NAME}-`));
  const stagedSkill = join(stagingRoot, SKILL_NAME);

  try {
    cpSync(sourceDirectory, stagedSkill, {
      recursive: true,
      filter: shouldCopyInstallEntry,
    });
    // Installed skills are self-contained: the Node core is copied together
    // with its runtime dependencies so check/convert/export/screenshot/surgical
    // never require Python or a second package install.
    cpSync(join(packageRoot, "bin"), join(stagedSkill, "bin"), {
      recursive: true,
      filter: shouldCopyInstallEntry,
    });
    cpSync(join(packageRoot, "lib"), join(stagedSkill, "lib"), {
      recursive: true,
      filter: shouldCopyInstallEntry,
    });
    const packageMetadata = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    const runtimeDependencies = Object.keys(packageMetadata.dependencies || {});
    for (const dependency of runtimeDependencies) {
      const source = resolveDependencyDirectory(dependency);
      const target = join(stagedSkill, "node_modules", dependency);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(source, target, {
        recursive: true,
        filter: shouldCopyInstallEntry,
      });
    }
    cpSync(join(packageRoot, "package.json"), join(stagedSkill, "package.json"));
    // Single canonical WASM in editor/; copy into skill tree for agent scripts.
    const stagedWasmDir = join(stagedSkill, "scripts", "local-export");
    mkdirSync(stagedWasmDir, { recursive: true });
    cpSync(CANONICAL_WASM, join(stagedWasmDir, "pptd_wasm_bg.wasm"));
    // Offline image/PPTX browser path needs the local neo-ppt mirror.
    const packagedEditor = join(packageRoot, "editor");
    if (!existsSync(join(packagedEditor, "index.html"))) {
      throw new Error(`packaged editor is missing: ${packagedEditor}`);
    }
    cpSync(packagedEditor, join(stagedSkill, "editor"), {
      recursive: true,
      filter: shouldCopyInstallEntry,
    });

    rmSync(destination, { recursive: true, force: true });
    renameSync(stagedSkill, destination);
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }

  console.log(
    replaced
      ? `Updated ${SKILL_NAME} at ${destination}`
      : `Installed ${SKILL_NAME} to ${destination}`,
  );
}

async function installSkill(options) {
  const targets = await resolveInstallTargets(options);
  for (const target of targets) {
    installSkillTo(target);
  }
}

async function main() {
  assertNodeVersion();
  const options = parseArguments(process.argv.slice(2));
  if (options.version) {
    printVersion();
    return;
  }
  if (options.help) {
    printHelp(options.command);
    return;
  }

  if (options.command === "install") {
    await installSkill(options);
    return;
  }

  if (options.command === "check") {
    const target = options.input || process.cwd();
    const pages = parsePageSpec(options.pages);
    const result = checkPptd(target, {
      pages,
      severity: options.severity,
      level: options.level,
      ...(options["text-overflow-width-ratio"] !== undefined
        ? { textOverflowWidthRatio: options["text-overflow-width-ratio"] }
        : {}),
      ...(options["text-overflow-height-ratio"] !== undefined
        ? { textOverflowHeightRatio: options["text-overflow-height-ratio"] }
        : {}),
      ...(options["text-overflow-min-overflow-px"] !== undefined
        ? { textOverflowMinOverflowPx: options["text-overflow-min-overflow-px"] }
        : {}),
    });
    const formatted = formatIssues(result);
    if (formatted) console.log(formatted);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (options.command === "convert") {
    if (!options.input) throw new Error("Missing required input path");
    const result = convertPptx(options.input, {
      ...(options.output ? { output: options.output } : {}),
    });
    console.log(
      `Converted ${options.input} to ${result.output} (${result.slides} slide${result.slides === 1 ? "" : "s"})`,
    );
    if (Array.isArray(result.warnings) && result.warnings.length > 0) {
      console.warn(`Warnings: ${result.warnings.join(", ")}`);
    }
    return;
  }

  if (options.command === "export") {
    if (!options.input) throw new Error("Missing required input path");
    const result = await exportPptx(options.input, {
      ...(options.output ? { output: options.output } : {}),
      transition: options.transition,
      embedFonts: options.embedFonts,
      browser: options.browser,
      force: options.force,
    });
    if (Array.isArray(result?.warnings) && result.warnings.length > 0) {
      for (const warning of result.warnings) {
        console.warn(`Warning: ${warning}`);
      }
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (options.command === "screenshot") {
    if (!options.input) throw new Error("Missing required input path");
    const { screenshotDeck } = await import("../lib/pptx/screenshot.mjs");
    const result = await screenshotDeck(options.input, {
      ...(options.output ? { output: options.output } : {}),
      ...(options.pages ? { pages: options.pages } : {}),
      format: options.format,
      scale: options.scale,
      overview: options.overview,
      ...(options.compare ? { compare: options.compare } : {}),
      threshold: options.threshold,
      ...(options.diffOut ? { diffOut: options.diffOut } : {}),
      force: options.force,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (options.command === "surgical") {
    if (options.action === "prep") {
      if (!options.input) throw new Error("Missing required input path");
      const result = prepPptx(
        options.input,
        options.slide !== null ? { slide: options.slide } : {},
      );
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatSurgicalPrep(result));
      }
      return;
    }
    if (options.action === "edit") {
      if (!options.input) throw new Error("Missing required input path");
      if (!options.ops) throw new Error("Missing --ops file");
      const result = editPptx(options.input, options.ops, {
        dryRun: options.dryRun,
        ...(options.output ? { output: options.output } : {}),
        mergeCandidate: options.mergeCandidate,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (options.action === "verify") {
      const selfTarget = options.self || (options.selfFlag ? options.input : null);
      if (selfTarget) {
        const result = verifyPptx(null, null, { self: selfTarget });
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (!options.before || !options.after) {
        throw new Error("verify requires --self <file> or both --before <old> and --after <new>");
      }
      const result = verifyPptx(
        options.before,
        options.after,
        options.manifest ? { manifest: options.manifest } : {},
      );
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    throw new Error("surgical action must be prep, edit, or verify");
  }

  const { server, url } = await startEditorServer({ port: options.port });
  console.log(`Open Kimi PPT editor is running at ${url}`);
  console.log("Press Ctrl+C to stop the server.");
  if (options.open) openBrowser(url);

  const shutdown = () => server.close(() => process.exit(0));
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
