import json
import os
import re
import subprocess
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory

command = os.environ["COMMAND"]
identity = os.environ.pop("IDENTITY", "")
archive = Path(os.environ["RUNNER_TEMP"]) / "plans.tar.age"
unit_path = re.compile(r"[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*")


def run(*args, **kwargs):
    if command != "validate":
        kwargs.setdefault("stdout", log)
        kwargs["stderr"] = log
    try:
        return subprocess.run(args, check=True, text=True, **kwargs)
    except subprocess.CalledProcessError:
        raise SystemExit(f"{args[0]} failed during {command}") from None


def read(*args):
    return run(*args, stdout=subprocess.PIPE).stdout.strip()


def output(key, value):
    with open(os.environ["GITHUB_OUTPUT"], "a") as stream:
        print(f"{key}<<END\n{value}\nEND", file=stream)


def select():
    scope = os.environ["SCOPE"]
    filters = []
    if scope == "affected":
        base = os.environ["BASE"]
        if not re.fullmatch("[a-f0-9]{40}", base):
            raise SystemExit("Affected runs need a base SHA")
        base = read("git", "merge-base", base, "HEAD")
        files = read("git", "diff", "--name-only", "--no-renames", "-z", base, "HEAD").split("\0")
        files = [f for f in files if f and not re.search(r"(^|/)(ansible|k8s|kubernetes)/|^\.github/|\.md$|\.git(keep|ignore)$", f)]
        if not files:
            return {}
        if any(Path(f).name == "terragrunt.hcl" and not Path(f).is_file() for f in files):
            raise SystemExit("Unit removed or moved. Reconcile state ownership manually.")
        if not {".tofu-version", ".terragrunt-version", "root.hcl", ".envrc"}.intersection(files):
            filters = ["--filter", f"...[{base}...HEAD]"]
            # Git filters miss nested OpenTofu modules and deleted shared sources.
            for file in files:
                if "/modules/" in file:
                    owner = file.split("/modules/")[0]
                    if not unit_path.fullmatch(owner):
                        raise SystemExit("Invalid module owner")
                    filters.extend(["--filter", "..." + owner])
                if "/shared/" in file:
                    parent = file.split("/shared/")[0]
                    if not unit_path.fullmatch(parent):
                        raise SystemExit("Invalid shared source")
                    filters.extend(["--filter", f"...{{./{parent}/*}}"])
    elif scope != "all":
        if not unit_path.fullmatch(scope):
            raise SystemExit("Expected affected, all or a unit path")
        filters = ["--filter", "./" + scope]

    units = json.loads(read("terragrunt", "find", "--as", "plan", "--dependencies", "--json", *filters))
    if not units:
        raise SystemExit("No matching units. Check the base SHA and Terragrunt filters.")
    return {u["path"]: u.get("dependencies", []) for u in units}


def queue(units, work):
    filters = []
    for unit in units:
        if not unit_path.fullmatch(unit) or not (Path(unit) / "terragrunt.hcl").is_file():
            raise SystemExit("Invalid or missing unit")
        filters.extend(["--filter", "./" + unit])
    if command == "apply":
        allowed = json.loads(read("terragrunt", "find", "--as", "apply", "--json", *filters))
        if {item["path"] for item in allowed} != set(units):
            raise SystemExit("Apply excluded for a planned unit")
    args = ["terragrunt", "run", "--all", "--parallelism", "4", *filters]
    options = ["--report-file", work / "report.json", "--report-format", "json"]
    flags = []
    if command == "validate":
        run(*args, "--", "init", "-backend=false", "-lockfile=readonly", "-input=false")
        options.append("--no-auto-init")
    else:
        os.environ["TF_CLI_ARGS_init"] = "-lockfile=readonly -input=false"
        options.extend(["--out-dir", work / "plans"])
        flags.extend(["-input=false", "-lock-timeout=5m", "-no-color"])
        if command == "plan":
            options.extend(["--json-out-dir", work / "json"])
    run(*args, *options, "--", command, *flags)
    report = json.loads((work / "report.json").read_text())
    if {r["Name"] for r in report if r["Result"] == "succeeded"} != set(units):
        raise SystemExit("Terragrunt skipped a selected unit")


def plan(units, work):
    rows = ["| Unit | Create | Update | Replace | Destroy | Outputs |", "|---|---:|---:|---:|---:|---|"]
    changed = []
    destructive = False
    producers = []
    for unit in sorted(units):
        data = json.loads((work / "json" / unit / "tfplan.json").read_text())
        resources = data.get("resource_changes", [])
        actions = [r["change"]["actions"] for r in resources]
        if any("forget" in a for a in actions):
            raise SystemExit("Reconcile state removals manually")
        replacements = sum("create" in a and "delete" in a for a in actions)
        deletes = actions.count(["delete"])
        destructive |= bool(deletes or replacements)
        outputs = any(o["actions"] != ["no-op"] for o in data.get("output_changes", {}).values())
        if outputs and any(unit in deps for deps in units.values()):
            producers.append(unit)
        if outputs or any(a not in (["read"], ["no-op"]) for a in actions) or any(
            "previous_address" in r or r["change"].get("importing") for r in resources
        ):
            changed.append(unit)
        counts = [actions.count(["create"]), actions.count(["update"]), replacements, deletes]
        rows.append(f"| `{unit}` | " + " | ".join(map(str, counts)) + (" | Changed |" if outputs else " | |"))

    if producers:
        rows.append("\nApply separately, then replan consumers: " + ", ".join(producers))
    summary = "\n".join(rows)
    output("summary", summary)
    Path(os.environ["GITHUB_STEP_SUMMARY"]).write_text(summary)
    with tarfile.open(work / "plans.tar", "w") as bundle:
        bundle.add(work / "plans", "plans")
        bundle.add(work / "run.log", "plan.txt")
        (work / "units.json").write_text(json.dumps(changed))
        bundle.add(work / "units.json", "units.json")
    run("age", "-r", os.environ["RECIPIENT"], "-o", archive, work / "plans.tar")
    output("archive", archive)
    if producers:
        output("deployment", "replan")
    elif changed:
        output("deployment", "tg-destructive" if destructive else "tg-apply")


def execute(work):
    if command == "apply":
        run("age", "-d", "-i", "-", "-o", work / "plans.tar", archive, input=identity + "\n")
        with tarfile.open(work / "plans.tar") as bundle:
            bundle.extractall(work, filter="data")
        units = json.loads((work / "units.json").read_text())
        if not units or not all((work / "plans" / u / "tfplan.tfplan").is_file() for u in units):
            raise SystemExit("Missing saved plans")
    else:
        if command == "validate":
            run("terragrunt", "hcl", "fmt", "--check")
            run("tofu", "fmt", "-recursive", "-check")
        run("terragrunt", "hcl", "validate")
        units = select()
        if not units:
            output("summary", "No affected units.")
            return
    queue(units, work)
    if command == "plan":
        plan(units, work)


with TemporaryDirectory() as directory:
    work = Path(directory)
    if command == "validate":
        execute(work)
    elif command in ("plan", "apply"):
        if command == "plan" and not re.fullmatch("age1[a-z0-9]+", os.environ["RECIPIENT"]):
            raise SystemExit("Missing age recipient")
        if command == "apply" and not identity:
            raise SystemExit("Missing age identity")
        if Path("scripts/credentials").is_file():
            os.environ["TG_AUTH_PROVIDER_CMD"] = str(Path("scripts/credentials").resolve())
            os.environ["TG_NO_DISCOVERY_AUTH_PROVIDER_CMD"] = "true"
        with (work / "run.log").open("w") as log:
            execute(work)
    else:
        raise SystemExit("Unknown Terragrunt command")
