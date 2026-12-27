const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { COMMAND, SCOPE, BASE, RUNNER_TEMP } = process.env;
const unitPath = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;
const log = COMMAND === "validate" ? "inherit" : "ignore";

function run(tool, args, capture = false) {
  const result = spawnSync(tool, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", capture ? "pipe" : log, log],
  });
  if (result.status !== 0) throw new Error(`${tool} failed during ${COMMAND}`);
  return result.stdout;
}

function output(key, value) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}<<END\n${value}\nEND\n`);
}

function find(command, filters) {
  const data = run("terragrunt", ["find", "--as", command, "--json", ...filters], true);
  return [...new Set(JSON.parse(data).map(unit => unit.path))].sort();
}

function select() {
  const filters = [];
  if (SCOPE === "affected") {
    if (!/^[a-f0-9]{40}$/.test(BASE)) throw new Error("Affected runs need a base SHA");
    const base = run("git", ["merge-base", BASE, "HEAD"], true).trim();
    const diff = run("git", ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"], true);
    const ignore = /(^|\/)(ansible|k8s|kubernetes)\/|^\.github\/|\.md$|\.git(keep|ignore)$/;
    const files = diff.split("\0").filter(file => file && !ignore.test(file));
    if (!files.length) return [];
    if (files.some(file => path.basename(file) === "terragrunt.hcl" && !fs.existsSync(file))) {
      throw new Error("Unit removed or moved. Reconcile state ownership manually.");
    }
    const globalFiles = [".tofu-version", ".terragrunt-version", "root.hcl", ".envrc"];
    if (!files.some(file => globalFiles.includes(file))) {
      filters.push("--filter", `...[${base}...HEAD]`);
      // Terragrunt's Git filters miss nested OpenTofu modules and deleted shared sources.
      for (const file of files) {
        const match = file.match(/^(.+?)\/(modules|shared)\//);
        if (!match) continue;
        const [, parent, kind] = match;
        if (!unitPath.test(parent)) throw new Error("Invalid source path");
        filters.push("--filter", kind === "modules" ? `...${parent}` : `...{./${parent}/*}`);
      }
    }
  } else if (SCOPE !== "all") {
    if (!unitPath.test(SCOPE)) throw new Error("Expected affected, all or a unit path");
    filters.push("--filter", `./${SCOPE}`);
  }
  const units = find("plan", filters);
  if (!units.length) throw new Error("No matching units. Check the base SHA and Terragrunt filters.");
  return units;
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
  output("summary", rows.join("\n"));
  fs.writeFileSync(process.env.GITHUB_STEP_SUMMARY, rows.join("\n"));
  return complete;
}

function queue(units) {
  const filters = units.flatMap(unit => {
    if (!unitPath.test(unit) || !fs.existsSync(path.join(unit, "terragrunt.hcl"))) {
      throw new Error("Invalid or missing unit");
    }
    return ["--filter", `./${unit}`];
  });
  if (COMMAND === "apply") {
    if (process.env.ALLOW_DESTRUCTIVE === "true" && (units.length !== 1 || units[0] !== SCOPE)) {
      throw new Error("Destructive approval must target exactly one unit");
    }
    const allowed = find("apply", filters);
    if (allowed.length !== units.length || units.some((unit, i) => unit !== allowed[i])) {
      throw new Error("Apply excluded for a selected unit");
    }
  }

  const args = ["run", "--all", "--parallelism", "4", ...filters];
  if (COMMAND === "validate") {
    run("terragrunt", [...args, "--", "init", "-backend=false", "-lockfile=readonly", "-input=false"]);
    run("terragrunt", [...args, "--no-auto-init", "--", "validate"]);
    return;
  }

  const work = fs.mkdtempSync(path.join(RUNNER_TEMP, "tg-"));
  const wrapper = path.join(__dirname, "tofu-ci.js");
  process.env.TF_CLI_ARGS_init = "-lockfile=readonly -input=false";
  process.env.CI_PLAN_DIR = work;
  process.env.CI_UNITS = JSON.stringify(units);
  let complete;
  try {
    run("terragrunt", [...args, "--tf-path", wrapper, "--out-dir", work, "--", COMMAND]);
  } finally {
    try {
      if (fs.existsSync(path.join(RUNNER_TEMP, "tg-plans"))) output("archive", "true");
      complete = summarize(units, work);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
  if (!complete) throw new Error("Missing results from the OpenTofu wrapper");
}

if (COMMAND === "validate") {
  run("terragrunt", ["hcl", "fmt", "--check"]);
  run("tofu", ["fmt", "-recursive", "-check"]);
} else if (COMMAND === "plan" || COMMAND === "apply") {
  if (!/^age1[a-z0-9]+$/.test(process.env.RECIPIENT)) throw new Error("Missing age recipient");
  if (fs.existsSync("scripts/credentials")) {
    process.env.TG_AUTH_PROVIDER_CMD = path.resolve("scripts/credentials");
    process.env.TG_NO_DISCOVERY_AUTH_PROVIDER_CMD = "true";
  }
} else {
  throw new Error("Unknown Terragrunt command");
}

run("terragrunt", ["hcl", "validate"]);
const units = select();
if (units.length) queue(units);
else output("summary", "No affected units.");
