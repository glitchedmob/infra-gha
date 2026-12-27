#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const flags = ["-input=false", "-lock-timeout=5m", "-no-color"];
const passthroughCommands = ["version", "-version", "--version", "init", "validate", "output", "show", "providers", "get", "fmt"];

function parseInvocation() {
  const [command, ...args] = process.argv.slice(2);
  if (passthroughCommands.includes(command)) return { command, args, passthrough: true };

  if (!["plan", "apply"].includes(command) || command !== process.env.CI_TOFU_COMMAND) {
    throw new Error("Unexpected OpenTofu command");
  }

  // Terragrunt supplies -out=PATH for plan and a positional PATH for apply with --out-dir.
  const target = args.pop();
  if (!target || args.some(arg => !["-auto-approve", "-input=false"].includes(arg))) {
    throw new Error("Unexpected OpenTofu arguments");
  }
  if (command === "plan" && !target.startsWith("-out=")) throw new Error("Missing plan destination");
  const binary = command === "plan" ? target.slice(5) : target;
  const directory = path.dirname(binary);
  const unit = path.relative(process.env.CI_PLAN_DIR, directory);
  if (!JSON.parse(process.env.CI_UNITS).includes(unit)) throw new Error("Unit not selected");
  if (binary !== path.join(process.env.CI_PLAN_DIR, unit, "tfplan.tfplan")) throw new Error("Unexpected plan path");

  const result = path.join(directory, "result.json");
  if (fs.existsSync(binary) || fs.existsSync(result)) throw new Error("Expected a fresh plan");
  return { command, unit, binary, text: path.join(directory, "tfplan.txt"), result };
}

function passthrough({ command, args }) {
  const result = spawnSync("tofu", [command, ...args], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}

function fail(status) {
  const error = new Error(status);
  error.publicStatus = status;
  throw error;
}

function generatePlan({ binary, text }) {
  const fd = fs.openSync(text, "wx", 0o600);
  try {
    const args = ["plan", ...flags, "-detailed-exitcode", `-out=${binary}`];
    const plan = spawnSync("tofu", args, { stdio: ["ignore", fd, "ignore"] });
    if (![0, 2].includes(plan.status)) fail("Plan failed");
    return plan.status === 2;
  } finally {
    fs.closeSync(fd);
  }
}

function encryptFiles(directory, recipient, files) {
  fs.mkdirSync(directory, { recursive: true });
  let failed = false;
  for (const file of files) {
    const encrypted = path.join(directory, path.basename(file) + ".age");
    const args = ["-r", recipient, "-o", encrypted, file];
    if (spawnSync("age", args, { stdio: "ignore" }).status !== 0) failed = true;
  }
  if (failed) fail("Encryption failed");
}

function encryptPlan({ unit, binary, text }) {
  const directory = path.join(process.env.RUNNER_TEMP, "tg-plans", unit);
  encryptFiles(directory, process.env.RECIPIENT, [binary, text]);
}

function summarizePlan({ binary }, counts) {
  const shown = spawnSync("tofu", ["show", "-json", binary], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
  if (shown.status !== 0) fail("Plan inspection failed");
  for (const resource of JSON.parse(shown.stdout).resource_changes || []) {
    const actions = resource.change.actions;
    if (actions.includes("forget")) fail("Manual state removal required");
    if (actions.includes("delete")) counts[actions.includes("create") ? "replace" : "destroy"]++;
    else if (actions.includes("create")) counts.create++;
    else if (actions.includes("update")) counts.update++;
  }
}

function enforceDeploymentPolicy({ unit }, counts) {
  if (!counts.destroy && !counts.replace) return;
  if (process.env.MODE !== "destructive" || process.env.SCOPE !== unit) {
    fail("Destructive approval required");
  }
}

function applyPlan({ binary, unit }) {
  // OpenTofu writes recovery state in its working directory, or dumps it to stderr if that write fails.
  const state = path.resolve("errored.tfstate");
  if (fs.existsSync(state)) fail("Existing recovery state");
  const log = path.join(path.dirname(binary), "apply.log");
  const fd = fs.openSync(log, "wx", 0o600);
  let applied;
  try {
    applied = spawnSync("tofu", ["apply", ...flags, binary], { stdio: ["ignore", fd, fd] });
  } finally {
    fs.closeSync(fd);
  }
  const hasState = fs.lstatSync(state, { throwIfNoEntry: false })?.isFile();
  if (applied.status === 0 && !hasState) return;

  const directory = path.join(process.env.RUNNER_TEMP, "tg-recovery", unit);
  encryptFiles(directory, process.env.RECOVERY_RECIPIENT, hasState ? [state, log] : [log]);
  if (hasState || /Failed to save state|Failed to persist state to backend/.test(fs.readFileSync(log, "utf8"))) {
    fail("State recovery required");
  }
  fail("Apply failed");
}

function main() {
  const invocation = parseInvocation();
  if (invocation.passthrough) return passthrough(invocation);

  const counts = { create: 0, update: 0, replace: 0, destroy: 0 };
  function finish(status) {
    fs.writeFileSync(invocation.result, JSON.stringify({ counts, status }), { flag: "wx" });
  }

  try {
    const changed = generatePlan(invocation);
    encryptPlan(invocation);
    summarizePlan(invocation, counts);
    if (!changed) return finish("Unchanged");
    if (invocation.command === "plan") return finish("Changes");

    enforceDeploymentPolicy(invocation, counts);
    applyPlan(invocation);
    finish("Applied");
  } catch (error) {
    finish(error.publicStatus || "Unit failed");
    process.exitCode = 1;
  }
}

main();
