#!/usr/bin/env python3
"""
End-to-end writeback benchmark for the @keeb/mongodb-datastore.

Drives the datastore's *actual* push path through real swamp CLI operations
against a SCRATCH namespace in the live `swamp` database (t_keeb_r_<ns>_*).
Nothing here imports the datastore's internal sync.ts; every number is what a
user pays at the CLI, including swamp-core's global lock and model execution.
These are therefore NOT directly comparable to the datastore-unit pushChanged
numbers (which exclude core overhead) — they're the end-to-end analogue.

Both numbers are read from swamp's own ms-resolution logs:

  cold push (full walk)
    Build K models on a plain filesystem datastore (data accumulates locally,
    nothing pushed), then `swamp datastore setup extension @keeb/mongodb-...`.
    The setup migration cold-pushes the whole local cache; we bracket
    `Pushing data to remote datastore...` -> `Push complete` and read
    `Files: N copied`. One-shot per repo, so each sample is a fresh repo.
    (We can't cold-push by dropping the remote on an existing repo: swamp GCs
    local raw bytes once they're safely remote, so there's nothing left to
    re-push.)

  incremental (fast path)
    On a repo already configured for mongo, a `swamp model method run`
    auto-pushes at the end and logs `Pushing changes to datastore...` ->
    `Pushed N file(s)`. Measured on a near-empty repo and again after the
    repo holds ~K*23 files — the case issue 011's fingerprint+sidecar fix
    targets: the fast path should stay ~flat as the repo grows.

Cleanup drops every scratch namespace touched and removes the temp repos +
their caches.
"""

import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time

DATASTORE_REPO = "/home/keeb/git/mongodb-swamp-datastore"
URI = "mongodb://hancock:27017/?replicaSet=rs0&authSource=admin"
USERNAME = "treehouse"
DATABASE = "swamp"
TENANT = "keeb"

MODELS = int(os.environ.get("WB_MODELS", "43"))          # ~23 files/run -> ~1000
REPEAT = int(os.environ.get("WB_REPEAT", "5"))           # incremental samples
COLD_REPEAT = int(os.environ.get("WB_COLD_REPEAT", "3"))  # cold samples (fresh repos)
RUN_ID = os.environ.get("WB_NAMESPACE", f"writeback-bench-{int(time.time())}")


def load_password():
    with open(f"{DATASTORE_REPO}/.env") as fh:
        for line in fh:
            if line.startswith("MONGO_PASSWORD="):
                return line.split("=", 1)[1].strip()
    sys.exit("MONGO_PASSWORD not found in datastore repo .env")


ENV = {**os.environ, "MONGO_PASSWORD": load_password()}


def swamp(args, cwd=None, debug=False):
    cmd = ["swamp", *args, "--log", "--log-level", "debug" if debug else "info"]
    p = subprocess.run(cmd, cwd=cwd, env=ENV, capture_output=True, text=True)
    return p.stdout + p.stderr


TS = re.compile(r"(\d{2}):(\d{2}):(\d{2})\.(\d{3})")


def ts_ms(line):
    m = TS.search(line)
    if not m:
        return None
    h, mi, s, ms = map(int, m.groups())
    return ((h * 60 + mi) * 60 + s) * 1000 + ms


def delta_ms(text, start_pat, end_pat):
    start = None
    for line in text.splitlines():
        if start is None and re.search(start_pat, line):
            start = ts_ms(line)
        elif start is not None and re.search(end_pat, line):
            end = ts_ms(line)
            if end is not None:
                d = end - start
                return d + 86_400_000 if d < 0 else d
    return None


def count_after(text, pat):
    m = re.search(pat, text)
    return int(m.group(1)) if m else None


def mongo_eval(snippet):
    js = (
        "import { MongoClient } from 'npm:mongodb@6.12.0';"
        f"const c=new MongoClient({URI!r},{{auth:{{username:{USERNAME!r},"
        "password:Deno.env.get('MONGO_PASSWORD')},authSource:'admin'});"
        f"await c.connect();const db=c.db({DATABASE!r});{snippet}await c.close();"
    )
    p = subprocess.run(["deno", "eval", js], env=ENV, capture_output=True, text=True)
    if p.returncode != 0:
        print(f"  [mongo_eval error] {p.stderr.strip()[-200:]}", file=sys.stderr)
    return p.stdout.strip()


def drop_namespace(ns):
    prefix = f"t_{TENANT}_r_{ns}"
    mongo_eval(
        "for(const s of ['_paths','_blobs','_locks'])"
        f"await db.collection({prefix!r}+s).drop().catch(()=>{{}});"
    )


def repo_cache(repo):
    repo_id = next(l.split()[1] for l in open(f"{repo}/.swamp.yaml")
                   if l.startswith("repoId:"))
    return os.path.expanduser(f"~/.swamp/repos/{repo_id}")


def build_models(repo, n, label=""):
    for i in range(n):
        swamp(["model", "create", "command/shell", f"m{i}"], cwd=repo)
        swamp(["model", "method", "run", f"m{i}", "execute",
               "--input", json.dumps({"run": f"seed-{label}-{i}"})], cwd=repo)


def setup_mongo(repo, ns, debug=False):
    cfg = json.dumps({
        "uri": URI, "username": USERNAME, "passwordEnv": "MONGO_PASSWORD",
        "database": DATABASE, "tenantId": TENANT, "namespace": ns,
    })
    return swamp(["datastore", "setup", "extension", "@keeb/mongodb-datastore",
                  "--repo-dir", repo, "--config", cfg], debug=debug)


def model_run_push(repo, name, run_val):
    txt = swamp(["model", "method", "run", name, "execute",
                 "--input", json.dumps({"run": run_val})], cwd=repo)
    ms = delta_ms(txt, r"Pushing changes to datastore", r"Pushed \d+ file")
    return ms, count_after(txt, r"Pushed (\d+) file")


# ---------------------------------------------------------------- scenarios

def scenario_cold():
    """COLD_REPEAT fresh repos: build K models on filesystem, then time the
    mongo setup migration (a genuine cold push of the whole local cache)."""
    print(f"\nscenario: cold push (full walk via setup migration), "
          f"{COLD_REPEAT} fresh repos x {MODELS} models")
    samples, counts = [], []
    for r in range(COLD_REPEAT):
        ns = f"{RUN_ID}-cold{r}"
        repo = tempfile.mkdtemp(prefix="wb-cold-")
        try:
            swamp(["repo", "init", repo, "--tool", "none"])
            build_models(repo, MODELS, label=f"c{r}")
            txt = setup_mongo(repo, ns, debug=True)
            ms = delta_ms(txt, r"Pushing data to remote datastore", r"Push complete")
            n = count_after(txt, r"Files:\s+(\d+) copied")
            if ms is not None:
                samples.append(ms); counts.append(n)
            print(f"  repo {r+1}/{COLD_REPEAT}: {ms} ms, {n} files copied")
        finally:
            drop_namespace(ns)
            shutil.rmtree(repo, ignore_errors=True)
            shutil.rmtree(repo_cache_safe(repo), ignore_errors=True)
    return samples, counts


def repo_cache_safe(repo):
    try:
        return repo_cache(repo)
    except (FileNotFoundError, StopIteration):
        return "/nonexistent"


def scenario_incremental():
    """One mongo-configured repo: measure a single model run on a near-empty
    repo, then again after the repo holds ~MODELS*23 files."""
    ns = f"{RUN_ID}-inc"
    repo = tempfile.mkdtemp(prefix="wb-inc-")
    small_s, small_c, scaled_s, scaled_c = [], [], [], []
    scaled_files = None
    try:
        swamp(["repo", "init", repo, "--tool", "none"])
        setup_mongo(repo, ns)
        swamp(["model", "create", "command/shell", "m0"], cwd=repo)

        print("\nscenario: incremental run @ small repo")
        for i in range(REPEAT):
            ms, n = model_run_push(repo, "m0", f"small-{i}-{time.time_ns()}")
            if ms is not None:
                small_s.append(ms); small_c.append(n)
            print(f"  run {i+1}/{REPEAT}: {ms} ms, pushed {n}")

        print(f"\nbuilding repo to ~{MODELS*23} files...")
        build_models(repo, MODELS, label="inc")
        scaled_files = remote_path_count(ns)

        print(f"\nscenario: incremental run @ ~{scaled_files} files")
        for i in range(REPEAT):
            ms, n = model_run_push(repo, "m0", f"scaled-{i}-{time.time_ns()}")
            if ms is not None:
                scaled_s.append(ms); scaled_c.append(n)
            print(f"  run {i+1}/{REPEAT}: {ms} ms, pushed {n}")
    finally:
        drop_namespace(ns)
        shutil.rmtree(repo, ignore_errors=True)
        shutil.rmtree(repo_cache_safe(repo), ignore_errors=True)
    return (small_s, small_c), (scaled_s, scaled_c), scaled_files


def remote_path_count(ns):
    out = mongo_eval(
        f"const n=await db.collection({f't_{TENANT}_r_{ns}_paths'!r})"
        ".countDocuments({deletedAt:null});console.log(n);"
    )
    try:
        return int(out.splitlines()[-1])
    except (ValueError, IndexError):
        return None


def med(xs):
    return round(statistics.median(xs)) if xs else None


def rng(xs):
    return f"{min(xs)}-{max(xs)}" if xs else "-"


def render(rows):
    name_w = max(len(r[0]) for r in rows)
    line = "=" * (name_w + 46)
    print("\n" + line)
    print(f"{'Scenario':<{name_w}}  {'metric':>9}  {'files':>6}  {'median':>8}  {'range(ms)':>11}")
    print("-" * (name_w + 46))
    for label, samples, counts in rows:
        files = med(counts) if counts else None
        m = med(samples)
        print(f"{label:<{name_w}}  {'writeback':>9}  {str(files or '-'):>6}  "
              f"{((str(m)+'ms') if m else '-'):>8}  {rng(samples):>11}")
    print(line)


def main():
    print(f"run id   : {RUN_ID}")
    print(f"models   : {MODELS}   incremental reps: {REPEAT}   cold reps: {COLD_REPEAT}")
    cold_s, cold_c = scenario_cold()
    (small_s, small_c), (scaled_s, scaled_c), scaled_files = scenario_incremental()
    render([
        (f"Cold push (full walk, ~{med(cold_c) or '?'} files)", cold_s, cold_c),
        ("Incremental run @ small repo", small_s, small_c),
        (f"Incremental run @ ~{scaled_files or '?'} files", scaled_s, scaled_c),
    ])
    print(f"\nrun_id={RUN_ID}  incremental reps={REPEAT}  cold reps={COLD_REPEAT}")
    print("metric = writeback (push) duration from swamp's own logs.")
    print("END-TO-END: includes swamp-core global lock + model execution;")
    print("not directly comparable to the datastore-unit pushChanged table.")


if __name__ == "__main__":
    main()
