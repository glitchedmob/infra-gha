const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");

const { MODE, SCOPE, BASE, RUNNER_TEMP } = process.env;
const command = {
  validate: "validate",
  preview: "plan",
  plan: "plan",
  apply: "apply",
  destructive: "apply",
}[MODE];
const unitPath = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;

function run(tool, args, capture = false) {
  const log = command === "validate" ? "inherit" : "ignore";
  const result = spawnSync(tool, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", capture ? "pipe" : log, log],
  });
  if (result.status !== 0) throw new Error(`${tool} failed during ${command}`);
  return result.stdout;
}

function output(key, value) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}<<END\n${value}\nEND\n`);
}

function validateConfiguration() {
  if (command === "validate") {
    run("terragrunt", ["hcl", "fmt", "--check"]);
    run("tofu", ["fmt", "-recursive", "-check"]);
  } else {
    if (!["plan", "apply"].includes(command)) throw new Error("Unknown execution mode");
    if (!/^age1[a-z0-9]+$/.test(process.env.RECIPIENT)) throw new Error("Missing age recipient");
    if (command === "apply") verifyRecoveryRecipient();
    if (fs.existsSync("scripts/credentials")) {
      process.env.TG_AUTH_PROVIDER_CMD = path.resolve("scripts/credentials");
      process.env.TG_NO_DISCOVERY_AUTH_PROVIDER_CMD = "true";
    }
  }
  run("terragrunt", ["hcl", "validate"]);
}

function verifyRecoveryRecipient() {
  const recipient = process.env.RECOVERY_RECIPIENT;
  if (!/^age1[a-z0-9]+$/.test(recipient) || recipient === process.env.RECIPIENT) {
    throw new Error("Set a separate TG_RECOVERY_RECIPIENT for recovery state");
  }
  const probe = spawnSync("age", ["-r", recipient], { input: "", stdio: ["pipe", "ignore", "ignore"] });
  if (probe.status !== 0) throw new Error("Cannot encrypt recovery state with TG_RECOVERY_RECIPIENT");
}

function isIgnoredFile(file) {
  return /(^|\/)(ansible|k8s|kubernetes)\/|^\.github\/|\.md$|\.git(keep|ignore)$/.test(file);
}

function isGlobalChange(file) {
  return [".tofu-version", ".terragrunt-version", "root.hcl", ".envrc"].includes(file);
}

function isRemovedUnit(file) {
  return path.basename(file) === "terragrunt.hcl" && !fs.existsSync(file);
}

// Terragrunt's Git filters miss nested OpenTofu modules and deleted shared sources.
function getSourceFilters(file) {
  const match = file.match(/^(.+?)\/(modules|shared)\//);
  if (!match) return [];
  const [, parent, kind] = match;
  if (!unitPath.test(parent)) throw new Error("Invalid source path");
  return [kind === "modules" ? `...${parent}` : `...{./${parent}/*}`];
}

function findUnits(action, filters = []) {
  const args = ["find", "--as", action, "--json", ...filters.flatMap(filter => ["--filter", filter])];
  const units = JSON.parse(run("terragrunt", args, true));
  if (!units.length && action === "plan") throw new Error("No matching units. Check the base SHA and filters.");
  return [...new Set(units.map(unit => unit.path))].sort();
}

function discoverUnits() {
  if (SCOPE === "all") return findUnits("plan");
  if (SCOPE !== "affected") {
    if (!unitPath.test(SCOPE)) throw new Error("Expected affected, all or a unit path");
    return findUnits("plan", [`./${SCOPE}`]);
  }

  if (!/^[a-f0-9]{40}$/.test(BASE)) throw new Error("Affected runs need a base SHA");
  const base = run("git", ["merge-base", BASE, "HEAD"], true).trim();
  if (command === "apply" && base !== BASE) {
    throw new Error("Deployment checkpoint is not an ancestor of HEAD. Reconcile all units manually.");
  }
  const diff = run("git", ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"], true);
  const files = diff.split("\0").filter(file => file && !isIgnoredFile(file));
  if (!files.length) return [];
  if (files.some(isRemovedUnit)) throw new Error("Unit removed or moved. Reconcile state ownership manually.");
  if (files.some(isGlobalChange)) return findUnits("plan");

  const sources = new Set(files.flatMap(getSourceFilters));
  return findUnits("plan", [`...[${base}...HEAD]`, ...sources]);
}

function unitFilters(units) {
  return units.map(unit => {
    if (!unitPath.test(unit) || !fs.existsSync(path.join(unit, "terragrunt.hcl"))) {
      throw new Error("Invalid or missing unit");
    }
    return `./${unit}`;
  });
}

function verifyDeploymentPolicy(units, filters) {
  if (command !== "apply") return;
  if (MODE === "destructive" && !isDeepStrictEqual(units, [SCOPE])) {
    throw new Error("Destructive approval must target exactly one unit");
  }
  const allowed = findUnits("apply", filters);
  if (!isDeepStrictEqual(allowed, units)) throw new Error("Apply excluded for a selected unit");
}

function validateUnits(args) {
  run("terragrunt", [...args, "--", "init", "-backend=false", "-lockfile=readonly", "-input=false"]);
  run("terragrunt", [...args, "--no-auto-init", "--", "validate"]);
}

function publishSummary(summary) {
  output("summary", summary);
  fs.writeFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

function summarize(units, work) {
  const rows = ["| Unit | Create | Update | Replace | Destroy | Status |", "|---|---:|---:|---:|---:|---|"];
  let complete = true;
  for (const unit of units) {
    const file = path.join(work, unit, "result.json");
    if (!fs.existsSync(file)) {
      rows.push(`| \`${unit}\` | | | | | Failed or skipped |`);
      complete = false;
      continue;
    }
    const { counts, status } = JSON.parse(fs.readFileSync(file, "utf8"));
    const values = [counts.create, counts.update, counts.replace, counts.destroy];
    if (!values.every(n => Number.isSafeInteger(n) && n >= 0) || !/^[A-Za-z ]{1,40}$/.test(status)) {
      throw new Error("Invalid plan summary");
    }
    rows.push(`| \`${unit}\` | ${values.join(" | ")} | ${status} |`);
  }
  publishSummary(rows.join("\n"));
  if (!complete) throw new Error("Missing results from the OpenTofu wrapper");
}

function runTerragrunt(units, args, work) {
  const wrapper = path.join(__dirname, "tofu-ci.js");
  process.env.TF_CLI_ARGS_init = "-lockfile=readonly -input=false";
  process.env.CI_TOFU_COMMAND = command;
  process.env.CI_PLAN_DIR = work;
  process.env.CI_UNITS = JSON.stringify(units);
  try {
    run("terragrunt", [...args, "--tf-path", wrapper, "--out-dir", work, "--", command]);
  } finally {
    if (fs.existsSync(path.join(RUNNER_TEMP, "tg-plans"))) output("archive", "true");
    summarize(units, work);
  }
}

function main() {
  validateConfiguration();
  const units = discoverUnits();
  if (!units.length) return publishSummary("No affected units.");

  const filters = unitFilters(units);
  const args = ["run", "--all", "--parallelism", "4", ...filters.flatMap(filter => ["--filter", filter])];
  if (command === "validate") return validateUnits(args);

  verifyDeploymentPolicy(units, filters);
  const work = fs.mkdtempSync(path.join(RUNNER_TEMP, "tg-"));
  try {
    runTerragrunt(units, args, work);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main();
