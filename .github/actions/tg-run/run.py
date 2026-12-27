import json
import os
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

command = os.environ["COMMAND"]
unit_path = re.compile(r"[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*")


def run(*args, capture=False):
    log = None if command == "validate" else subprocess.DEVNULL
    try:
        return subprocess.run(args, check=True, text=True, stdout=subprocess.PIPE if capture else log, stderr=log)
    except subprocess.CalledProcessError:
        raise SystemExit(f"{args[0]} failed during {command}") from None


def read(*args):
    return run(*args, capture=True).stdout.strip()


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
            return []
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

    units = json.loads(read("terragrunt", "find", "--as", "plan", "--json", *filters))
    if not units:
        raise SystemExit("No matching units. Check the base SHA and Terragrunt filters.")
    return sorted({u["path"] for u in units})


def summarize(units, work):
    rows = ["| Unit | Create | Update | Replace | Destroy | Status |", "|---|---:|---:|---:|---:|---|"]
    complete = True
    for unit in units:
        path = work / unit / "result.json"
        if not path.is_file():
            rows.append(f"| `{unit}` | | | | | Failed or skipped |")
            complete = False
            continue
        result = json.loads(path.read_text())
        counts = [result["counts"][key] for key in ("create", "update", "replace", "destroy")]
        if not all(type(n) is int and n >= 0 for n in counts) or not re.fullmatch("[A-Za-z ]{1,40}", result["status"]):
            raise SystemExit("Invalid plan summary")
        rows.append(f"| `{unit}` | " + " | ".join(map(str, counts)) + f" | {result['status']} |")
    summary = "\n".join(rows)
    output("summary", summary)
    Path(os.environ["GITHUB_STEP_SUMMARY"]).write_text(summary)
    return complete


def queue(units, work):
    filters = []
    for unit in units:
        if not unit_path.fullmatch(unit) or not (Path(unit) / "terragrunt.hcl").is_file():
            raise SystemExit("Invalid or missing unit")
        filters.extend(["--filter", "./" + unit])
    if command == "apply":
        if os.environ["ALLOW_DESTRUCTIVE"] == "true" and units != [os.environ["SCOPE"]]:
            raise SystemExit("Destructive approval must target exactly one unit")
        allowed = json.loads(read("terragrunt", "find", "--as", "apply", "--json", *filters))
        if {item["path"] for item in allowed} != set(units):
            raise SystemExit("Apply excluded for a selected unit")

    args = ["terragrunt", "run", "--all", "--parallelism", "4", *filters]
    if command == "validate":
        run(*args, "--", "init", "-backend=false", "-lockfile=readonly", "-input=false")
        run(*args, "--no-auto-init", "--", "validate")
        return

    os.environ.update(
        TF_CLI_ARGS_init="-lockfile=readonly -input=false",
        CI_PLAN_DIR=str(work),
        CI_UNITS=json.dumps(units),
    )
    wrapper = Path(__file__).with_name("tofu-ci.py").resolve()
    try:
        run(*args, "--tf-path", wrapper, "--out-dir", work, "--", command)
    finally:
        if (Path(os.environ["RUNNER_TEMP"]) / "tg-plans").is_dir():
            output("archive", "true")
        complete = summarize(units, work)
    if not complete:
        raise SystemExit("Missing results from the OpenTofu wrapper")


if command == "validate":
    run("terragrunt", "hcl", "fmt", "--check")
    run("tofu", "fmt", "-recursive", "-check")
elif command in ("plan", "apply"):
    if not re.fullmatch("age1[a-z0-9]+", os.environ["RECIPIENT"]):
        raise SystemExit("Missing age recipient")
    if Path("scripts/credentials").is_file():
        os.environ["TG_AUTH_PROVIDER_CMD"] = str(Path("scripts/credentials").resolve())
        os.environ["TG_NO_DISCOVERY_AUTH_PROVIDER_CMD"] = "true"
else:
    raise SystemExit("Unknown Terragrunt command")

run("terragrunt", "hcl", "validate")
units = select()
if units:
    with TemporaryDirectory() as directory:
        queue(units, Path(directory))
else:
    output("summary", "No affected units.")
