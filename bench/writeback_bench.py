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

  cold join
    A second checkout of a populated repo (same .swamp.yaml and repo id, no
    local state) runs its first command, `model list`. On v2 that is a cold
    pull into an emptied ~/.swamp/repos/<id> cache; on v3 it restores the
    commit log from the Litestream replica and materialises the read model.

Every scenario also records the CLI's wall time, the one metric v2 and v3
share: v3 has no push phase to bracket (each command commits as it goes and
confirms replication at teardown), so the log-bracket column is v2-only.

WB_FORMAT=3 runs the same scenarios against a v3 datastore (`--format 3`,
chunks + control plane in Mongo, commit log replicated to S3 via
BENCH_S3_ENDPOINT / BENCH_S3_BUCKET). v3 setup refuses a repo that already
holds records, so the v3 cold scenario is the join, not a setup migration.

BENCH_MONGO_URI / _USERNAME / _DATABASE / _TENANT retarget the bench (e.g. at
a throwaway local replica set); MONGO_PASSWORD in the environment wins over
the datastore repo's .env. Defaults are the live hancock cluster.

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
URI = os.environ.get("BENCH_MONGO_URI",
                     "mongodb://hancock:27017/?replicaSet=rs0&authSource=admin")
USERNAME = os.environ.get("BENCH_MONGO_USERNAME", "treehouse")
DATABASE = os.environ.get("BENCH_MONGO_DATABASE", "swamp")
TENANT = os.environ.get("BENCH_MONGO_TENANT", "keeb")

FORMAT = int(os.environ.get("WB_FORMAT", "2"))
S3_ENDPOINT = os.environ.get("BENCH_S3_ENDPOINT")
S3_BUCKET = os.environ.get("BENCH_S3_BUCKET")

MODELS = int(os.environ.get("WB_MODELS", "43"))          # ~23 files/run -> ~1000
REPEAT = int(os.environ.get("WB_REPEAT", "5"))           # incremental samples
COLD_REPEAT = int(os.environ.get("WB_COLD_REPEAT", "3"))  # cold samples (fresh repos)
RUN_ID = os.environ.get("WB_NAMESPACE", f"wb{FORMAT}-{int(time.time())}")

if FORMAT not in (2, 3):
    sys.exit("WB_FORMAT must be 2 or 3")
if FORMAT == 3 and not S3_BUCKET:
    sys.exit("WB_FORMAT=3 needs BENCH_S3_BUCKET (and BENCH_S3_ENDPOINT for an "
             "S3-compatible server) plus AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY")


def load_password():
    if os.environ.get("MONGO_PASSWORD"):
        return os.environ["MONGO_PASSWORD"]
    with open(f"{DATASTORE_REPO}/.env") as fh:
        for line in fh:
            if line.startswith("MONGO_PASSWORD="):
                return line.split("=", 1)[1].strip()
    sys.exit("MONGO_PASSWORD not found in datastore repo .env")


ENV = {**os.environ, "MONGO_PASSWORD": load_password()}


def swamp_timed(args, cwd=None, debug=False, log=True):
    """Run swamp; return (combined output, wall ms, exit code). log=False
    keeps stdout pure (for --json)."""
    cmd = ["swamp", *args]
    if log:
        cmd += ["--log", "--log-level", "debug" if debug else "info"]
    t0 = time.monotonic()
    p = subprocess.run(cmd, cwd=cwd, env=ENV, capture_output=True, text=True)
    wall = round((time.monotonic() - t0) * 1000)
    return p.stdout + p.stderr, wall, p.returncode


def swamp(args, cwd=None, debug=False):
    out, _wall, code = swamp_timed(args, cwd=cwd, debug=debug)
    if code != 0:
        print(f"  [swamp {' '.join(args[:3])} exit {code}] {out.strip()[-400:]}",
              file=sys.stderr)
    return out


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
    """Drop every collection under the namespace prefix (v2 and v3 alike).
    The v3 replica's objects under bench/<ns>/ in the S3 bucket are left: the
    bench targets a throwaway bucket."""
    prefix = f"t_{TENANT}_r_{ns}"
    mongo_eval(
        f"for(const s of ['_paths','_blobs','_locks','_control','_v3chunks'])"
        f"await db.collection({prefix!r}+s).drop().catch(()=>{{}});"
    )


def repo_cache(repo):
    repo_id = next(l.split()[1] for l in open(f"{repo}/.swamp.yaml")
                   if l.startswith("repoId:"))
    return os.path.expanduser(f"~/.swamp/repos/{repo_id}")


def repo_cache_safe(repo):
    try:
        return repo_cache(repo)
    except (FileNotFoundError, StopIteration):
        return "/nonexistent"


def init_repo(prefix):
    """A fresh repo that loads the datastore from its working tree (the same
    way proxmox-manager does), so the bench measures the code on disk rather
    than whatever is published. BENCH_DATASTORE_SRC overrides the source path
    (e.g. a worktree of another branch, for A/B runs)."""
    repo = tempfile.mkdtemp(prefix=prefix)
    swamp(["repo", "init", repo, "--tool", "none"])
    src = os.environ.get("BENCH_DATASTORE_SRC", DATASTORE_REPO)
    with open(f"{repo}/.swamp-sources.yaml", "w") as fh:
        fh.write(f"sources:\n  - path: {src}\n    only:\n      - datastores\n")
    return repo


def build_models(repo, n, label=""):
    for i in range(n):
        # m0 may exist already (the incremental scenario's); creating it again
        # just fails, quietly.
        swamp_timed(["model", "create", "command/shell", f"m{i}"], cwd=repo)
        swamp(["model", "method", "run", f"m{i}", "execute",
               "--input", json.dumps({"run": f"echo seed-{label}-{i}"})], cwd=repo)


def mongo_config(ns):
    cfg = {
        "uri": URI, "username": USERNAME, "passwordEnv": "MONGO_PASSWORD",
        "database": DATABASE, "tenantId": TENANT, "namespace": ns,
    }
    if FORMAT == 3:
        replica = {"bucket": S3_BUCKET, "prefix": f"bench/{ns}"}
        if S3_ENDPOINT:
            replica["endpoint"] = S3_ENDPOINT
        cfg["replica"] = replica
    return cfg


def setup_mongo(repo, ns, debug=False):
    args = ["datastore", "setup", "extension", "@keeb/mongodb-datastore",
            "--repo-dir", repo, "--config", json.dumps(mongo_config(ns))]
    if FORMAT == 3:
        args += ["--format", "3"]
    out, _wall, code = swamp_timed(args, debug=debug)
    if code != 0:
        sys.exit(f"datastore setup failed (exit {code}):\n{out.strip()[-1500:]}")
    return out


def model_run_push(repo, name, run_val):
    """One model run. Returns (log-bracketed push ms or None, files pushed or
    None, CLI wall ms). On v3 there is no push bracket."""
    txt, wall, code = swamp_timed(["model", "method", "run", name, "execute",
                                   "--input", json.dumps({"run": f"echo {run_val}"})],
                                  cwd=repo)
    if code != 0:
        print(f"  [model run exit {code}] {txt.strip()[-400:]}", file=sys.stderr)
        return None, None, None
    ms = delta_ms(txt, r"Pushing changes to datastore", r"Pushed \d+ file")
    return ms, count_after(txt, r"Pushed (\d+) file"), wall


def checkout_of(repo):
    """A second checkout: the repo's files without its .swamp/ state, the
    way a teammate's `git clone` arrives. v2 keys its cache on the repo id,
    which the copy shares, so that cache is emptied to make the pull cold."""
    clone = tempfile.mkdtemp(prefix="wb-join-")
    for entry in os.listdir(repo):
        if entry == ".swamp":
            continue
        src, dst = os.path.join(repo, entry), os.path.join(clone, entry)
        if os.path.isdir(src):
            shutil.copytree(src, dst, symlinks=True)
        else:
            shutil.copy2(src, dst)
    if FORMAT == 2:
        shutil.rmtree(repo_cache_safe(repo), ignore_errors=True)
    return clone


# ---------------------------------------------------------------- scenarios

def scenario_cold():
    """v2 only: COLD_REPEAT fresh repos, K models on filesystem each, then
    time the mongo setup migration (a genuine cold push of the whole cache)."""
    print(f"\nscenario: cold push (full walk via setup migration), "
          f"{COLD_REPEAT} fresh repos x {MODELS} models")
    samples, counts, walls = [], [], []
    for r in range(COLD_REPEAT):
        ns = f"{RUN_ID}-cold{r}"
        repo = init_repo("wb-cold-")
        try:
            build_models(repo, MODELS, label=f"c{r}")
            t0 = time.monotonic()
            txt = setup_mongo(repo, ns, debug=True)
            walls.append(round((time.monotonic() - t0) * 1000))
            ms = delta_ms(txt, r"Pushing data to remote datastore", r"Push complete")
            n = count_after(txt, r"Files:\s+(\d+) copied")
            if ms is not None:
                samples.append(ms); counts.append(n)
            print(f"  repo {r+1}/{COLD_REPEAT}: {ms} ms push, {walls[-1]} ms "
                  f"wall, {n} files copied")
        finally:
            drop_namespace(ns)
            shutil.rmtree(repo_cache_safe(repo), ignore_errors=True)
            shutil.rmtree(repo, ignore_errors=True)
    return samples, counts, walls


def scenario_incremental_and_join():
    """One mongo-configured repo: a model run on a near-empty repo, then
    again once it holds ~MODELS*23 files, then COLD_REPEAT fresh checkouts
    joining the populated repo."""
    ns = f"{RUN_ID}-inc"
    repo = init_repo("wb-inc-")
    small, scaled, join = ([], [], []), ([], [], []), []
    scaled_files = None
    clones = []

    def record(bucket, ms, n, wall):
        if wall is None:
            return
        bucket[2].append(wall)
        if ms is not None:
            bucket[0].append(ms); bucket[1].append(n)

    try:
        setup_mongo(repo, ns)
        swamp(["model", "create", "command/shell", "m0"], cwd=repo)

        print("\nscenario: incremental run @ small repo")
        for i in range(REPEAT):
            ms, n, wall = model_run_push(repo, "m0", f"small-{i}-{time.time_ns()}")
            record(small, ms, n, wall)
            print(f"  run {i+1}/{REPEAT}: {wall} ms wall, push {ms} ms, pushed {n}")

        print(f"\nbuilding repo to ~{MODELS*23} files...")
        t0 = time.monotonic()
        build_models(repo, MODELS, label="inc")
        build_s = time.monotonic() - t0
        scaled_files = repo_file_count(repo, ns)
        print(f"  built in {build_s:.1f}s ({MODELS} creates + {MODELS} runs)")

        print(f"\nscenario: incremental run @ ~{scaled_files} files")
        for i in range(REPEAT):
            ms, n, wall = model_run_push(repo, "m0", f"scaled-{i}-{time.time_ns()}")
            record(scaled, ms, n, wall)
            print(f"  run {i+1}/{REPEAT}: {wall} ms wall, push {ms} ms, pushed {n}")

        print(f"\nscenario: cold join of the ~{scaled_files}-file repo, "
              f"{COLD_REPEAT} fresh checkouts")
        for r in range(COLD_REPEAT):
            clone = checkout_of(repo)
            clones.append(clone)
            out, wall, code = swamp_timed(["model", "list", "--json"],
                                          cwd=clone, log=False)
            listed = None
            try:
                listed = len(json.loads(out[out.index("{"):]).get("results", []))
            except ValueError:
                pass
            if code == 0:
                join.append(wall)
            else:
                print(f"  [join exit {code}] {out.strip()[-600:]}", file=sys.stderr)
            print(f"  checkout {r+1}/{COLD_REPEAT}: {wall} ms wall, "
                  f"{listed} models listed")
    finally:
        drop_namespace(ns)
        for c in [repo, *clones]:
            shutil.rmtree(repo_cache_safe(c), ignore_errors=True)
            shutil.rmtree(c, ignore_errors=True)
    return small, scaled, join, scaled_files


def repo_file_count(repo, ns):
    """Live files in the datastore: v2's remote path count, or on v3 the
    records the checkout materialised (v3 keeps no per-file remote index)."""
    if FORMAT == 2:
        out = mongo_eval(
            f"const n=await db.collection({f't_{TENANT}_r_{ns}_paths'!r})"
            ".countDocuments({deletedAt:null});console.log(n);"
        )
        try:
            return int(out.splitlines()[-1])
        except (ValueError, IndexError):
            return None
    total = 0
    for base in (f"{repo}/.swamp/{ns}", f"{repo}/.swamp"):
        if os.path.isdir(base):
            for sub in ("data", "outputs", "workflow-runs",
                        "definitions-evaluated", "auto-definitions"):
                for _root, _dirs, files in os.walk(os.path.join(base, sub)):
                    total += len(files)
            if total:
                return total
    return total or None


def med(xs):
    return round(statistics.median(xs)) if xs else None


def rng(xs):
    return f"{min(xs)}-{max(xs)}" if xs else "-"


def render(rows):
    name_w = max(len(r[0]) for r in rows)
    line = "=" * (name_w + 58)
    print("\n" + line)
    print(f"{'Scenario':<{name_w}}  {'files':>6}  {'push med':>9}  "
          f"{'wall med':>9}  {'wall range(ms)':>15}")
    print("-" * (name_w + 58))
    for label, samples, counts, walls in rows:
        files = med([c for c in counts if c is not None]) if counts else None
        m = med(samples)
        w = med(walls)
        print(f"{label:<{name_w}}  {str(files or '-'):>6}  "
              f"{((str(m)+'ms') if m is not None else '-'):>9}  "
              f"{((str(w)+'ms') if w is not None else '-'):>9}  "
              f"{rng(walls):>15}")
    print(line)


def main():
    print(f"run id   : {RUN_ID}   format: v{FORMAT}   mongo: {URI}")
    print(f"models   : {MODELS}   incremental reps: {REPEAT}   cold reps: {COLD_REPEAT}")
    rows = []
    if FORMAT == 2:
        cold_s, cold_c, cold_w = scenario_cold()
        rows.append((f"Cold push via setup (~{med(cold_c) or '?'} files)",
                     cold_s, cold_c, cold_w))
    small, scaled, join, scaled_files = scenario_incremental_and_join()
    rows += [
        ("Incremental run @ small repo", *small),
        (f"Incremental run @ ~{scaled_files or '?'} files", *scaled),
        (f"Cold join (first cmd) @ ~{scaled_files or '?'} files", [], [], join),
    ]
    render(rows)
    print(f"\nrun_id={RUN_ID}  format=v{FORMAT}  incremental reps={REPEAT}  "
          f"cold reps={COLD_REPEAT}")
    print("push med = v2 push phase from swamp's own logs (v2 only).")
    print("wall med = whole CLI command, incl. core locks, model execution and,")
    print("on v3, the commit + Litestream replication confirm at teardown.")
    if os.environ.get("BENCH_JSON"):
        with open(os.environ["BENCH_JSON"], "w") as fh:
            json.dump({"run_id": RUN_ID, "format": FORMAT, "models": MODELS,
                       "rows": [{"label": r[0], "push": r[1], "files": r[2],
                                 "wall": r[3]} for r in rows]}, fh, indent=2)


if __name__ == "__main__":
    main()
