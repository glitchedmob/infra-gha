#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const [command, ...args] = process.argv.slice(2);
const passthrough = ["version", "-version", "--version", "init", "validate", "output", "show", "providers", "get", "fmt"];
if (passthrough.includes(command)) {
  const result = spawnSync("tofu", [command, ...args], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}

// Terragrunt supplies -out=PATH for plan and a positional PATH for apply with --out-dir.
const target = args.pop();
if (!target || !["plan", "apply"].includes(command) || command !== process.env.COMMAND ||
    args.some(arg => !["-auto-approve", "-input=false"].includes(arg))) {
  throw new Error("Unexpected OpenTofu command or arguments");
}
const plan = command === "plan" ? target.slice(5) : target;
const unit = path.relative(process.env.CI_PLAN_DIR, path.dirname(plan));
const resultFile = path.join(path.dirname(plan), "result.json");
if ((command === "plan" && !target.startsWith("-out=")) || !JSON.parse(process.env.CI_UNITS).includes(unit) ||
    plan !== path.join(process.env.CI_PLAN_DIR, unit, "tfplan.tfplan") || fs.existsSync(plan) || fs.existsSync(resultFile)) {
  throw new Error("Expected a fresh plan path for a selected unit");
}

const counts = { create: 0, update: 0, replace: 0, destroy: 0 };
function finish(status, code = 0) {
  fs.writeFileSync(resultFile, JSON.stringify({ counts, status }), { flag: "wx" });
  process.exit(code);
}

const flags = ["-input=false", "-lock-timeout=5m", "-no-color"];
const text = path.join(path.dirname(plan), "tfplan.txt");
const fd = fs.openSync(text, "wx", 0o600);
const planned = spawnSync("tofu", ["plan", ...flags, "-detailed-exitcode", `-out=${plan}`], {
  stdio: ["ignore", fd, "ignore"],
});
fs.closeSync(fd);
if (![0, 2].includes(planned.status)) finish("Plan failed", 1);

const destination = path.join(process.env.RUNNER_TEMP, "tg-plans", unit);
fs.mkdirSync(destination, { recursive: true });
for (const file of [plan, text]) {
  const encrypted = path.join(destination, path.basename(file) + ".age");
  const result = spawnSync("age", ["-r", process.env.RECIPIENT, "-o", encrypted, file], { stdio: "ignore" });
  if (result.status !== 0) finish("Encryption failed", 1);
}

const shown = spawnSync("tofu", ["show", "-json", plan], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
if (shown.status !== 0) finish("Plan inspection failed", 1);
for (const resource of JSON.parse(shown.stdout).resource_changes || []) {
  const actions = resource.change.actions;
  if (actions.includes("forget")) finish("Manual state removal required", 1);
  if (actions.includes("delete")) counts[actions.includes("create") ? "replace" : "destroy"]++;
  else if (actions.includes("create")) counts.create++;
  else if (actions.includes("update")) counts.update++;
}

if (planned.status === 0) finish("Unchanged");
if (command === "plan") finish("Changes");
if ((counts.destroy || counts.replace) && (process.env.ALLOW_DESTRUCTIVE !== "true" || process.env.SCOPE !== unit)) {
  finish("Destructive approval required", 1);
}
const applied = spawnSync("tofu", ["apply", ...flags, plan], { stdio: "ignore" });
if (applied.status !== 0) finish("Apply failed", 1);
finish("Applied");
