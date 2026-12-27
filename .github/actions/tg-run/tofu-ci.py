#!/usr/bin/env python3
import json
import os
import subprocess
import sys
from pathlib import Path


def execute(command, args):
    # Terragrunt supplies -out=PATH for plan and a positional PATH for apply with --out-dir.
    target = args.pop()
    if command == "plan" and not target.startswith("-out="):
        raise SystemExit("Missing Terragrunt plan destination")
    if command != os.environ["COMMAND"] or set(args) - {"-auto-approve", "-input=false"}:
        raise SystemExit("Unexpected OpenTofu command or arguments")
    path = Path(target.removeprefix("-out="))
    unit = path.parent.relative_to(os.environ["CI_PLAN_DIR"]).as_posix()
    if unit not in json.loads(os.environ["CI_UNITS"]):
        raise SystemExit("Unit not selected")
    result = path.parent / "result.json"
    if path.name != "tfplan.tfplan" or path.exists() or result.exists():
        raise SystemExit("Expected a fresh per-unit plan path")

    counts = dict(create=0, update=0, replace=0, destroy=0)

    def record(status):
        result.write_text(json.dumps({"counts": counts, "status": status}))

    flags = ["-input=false", "-lock-timeout=5m", "-no-color"]
    text = path.with_suffix(".txt")
    with text.open("xb") as stream:
        plan = subprocess.run(["tofu", "plan", *flags, "-detailed-exitcode", f"-out={path}"], stdout=stream)
    if plan.returncode not in (0, 2):
        raise SystemExit("OpenTofu plan failed")

    destination = Path(os.environ["RUNNER_TEMP"]) / "tg-plans" / unit
    destination.mkdir(parents=True, exist_ok=True)
    for source in (path, text):
        encrypted = destination / (source.name + ".age")
        subprocess.run(["age", "-r", os.environ["RECIPIENT"], "-o", encrypted, source], check=True)

    data = json.loads(subprocess.check_output(["tofu", "show", "-json", path]))
    for resource in data.get("resource_changes", []):
        actions = resource["change"]["actions"]
        if "forget" in actions:
            record("Manual state removal required")
            raise SystemExit(1)
        if "delete" in actions:
            counts["replace" if "create" in actions else "destroy"] += 1
        elif "create" in actions:
            counts["create"] += 1
        elif "update" in actions:
            counts["update"] += 1

    if plan.returncode == 0:
        return record("Unchanged")
    if command == "plan":
        return record("Changes")
    if counts["destroy"] or counts["replace"]:
        if os.environ["ALLOW_DESTRUCTIVE"] != "true" or os.environ["SCOPE"] != unit:
            record("Destructive approval required")
            raise SystemExit(1)

    apply = subprocess.run(["tofu", "apply", *flags, path])
    if apply.returncode:
        record("Apply failed")
        raise SystemExit(1)
    record("Applied")


command, *args = sys.argv[1:]
if command in {"version", "-version", "--version", "init", "validate", "output", "show", "providers", "get", "fmt"}:
    os.execvp("tofu", ["tofu", command, *args])
if command not in {"plan", "apply"} or not args:
    raise SystemExit("Unsupported CI command")

execute(command, args)
