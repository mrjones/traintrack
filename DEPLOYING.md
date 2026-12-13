# Deploying TrainTrack

How to cut a release and push it to production (http://traintrack.nyc).

Releases are infrequent — assume you have forgotten everything. Work through
this top to bottom.

## Overview

Two images are built from this repo, both into `gcr.io/mrjones-gke`:

| Image | Built from | Deployed by |
| --- | --- | --- |
| `traintrack` (frontend) | `Dockerfile` + `bin/server` | `frontend-kube.yaml` |
| `traintrack-feedproxy` | `build/feedproxy/Dockerfile` | `feedproxy-kube.yaml` |

`buildimage.sh` **always builds and pushes both**, but pushing an image does not
deploy it. A change only goes live when the `image:` tag in the corresponding
`*-kube.yaml` is bumped and applied. Most changes are frontend-only, so
normally you only apply `frontend-kube.yaml`.

## Version tags

Format is `YYYY-MM-DD.N`, where `N` starts at `0` and increments if you cut more
than one release in a day — e.g. `2025-01-03.1`, `2026-09-13.0`.

The tag is the Docker image tag *and* the user-visible build label: it is passed
as `TRAINTRACK_VERSION` into both `cargo build` (via `build.rs`) and the webpack
prod config (`BUILD_LABEL`).

List what is already published:

```bash
gcloud container images list-tags gcr.io/mrjones-gke/traintrack --limit=10
```

## Prerequisites

Check all of these *before* building — several fail late and waste a full
release build.

```bash
docker info                      # daemon must be running
cargo --version
gcloud auth list                 # must show an ACTIVE account
kubectl config current-context   # must be gke_mrjones-gke_us-east1_cluster-2
```

**gcloud credentials expire.** `gcloud auth list` showing an account is *not*
enough — the refresh token may still be dead. Confirm with a real API call:

```bash
gcloud container images list-tags gcr.io/mrjones-gke/traintrack --limit=1
```

If that errors with `invalid_grant: Bad Request`, re-authenticate:

```bash
gcloud auth login
```

**Tool paths.** On the dev box several tools are not on the default `PATH` of
a non-interactive shell, and the system `npm` (Node 20.0.0 / npm 9.6.4) is
broken — every command fails with `builtins is not a function` — and too old:
the webclient needs Node 22+ (`engines` in `webclient/package.json`). Use:

```bash
export PATH=$HOME/.nvm/versions/node/v22.15.0/bin:$HOME/.cargo/bin:$HOME/gcloud-scratch/google-cloud-sdk/bin:$PATH
```

**Node dependencies** must be installed, or the webpack step fails:

```bash
cd webclient && npm install
```

## Release steps

### 1. Sync and pick a tag

```bash
git pull --ff-only
```

If you have local work in progress, see
[Do not ship uncommitted WIP](#do-not-ship-uncommitted-wip) below.

### 2. Update the About page

`webclient/src/about-page.tsx` has a "Recent changes" list, newest entry at the
bottom. Add a one-line entry dated to match the release tag. If the change came
from an outside contributor, credit them with a link to their GitHub profile.

### 3. Build and push both images

```bash
./buildimage.sh 2026-09-13.0
```

This compiles the Rust binaries in release mode, bundles the webclient JS,
builds both Docker images, tags them for GCR, and pushes them.

### 4. Bump the deployed image tag

Edit the `image:` line in `frontend-kube.yaml`:

```yaml
image: gcr.io/mrjones-gke/traintrack:2026-09-13.0
```

Only touch `feedproxy-kube.yaml` if the feedproxy actually changed — see the
warning below before you do.

### 5. Apply and watch the rollout

```bash
kubectl apply -f frontend-kube.yaml
kubectl rollout status deployment/traintrack
```

`kubectl rollout status` blocks until all replicas are healthy, and is the real
signal that the release is good. The deployment runs 2 replicas with a liveness
probe on `/` at port 3837, so a server that panics on startup shows up as pods
stuck in `CrashLoopBackOff` rather than a clean failure.

### 6. Verify

Confirm the new pods are running with zero restarts — a restart count climbing
from 0 means the server is crashing on startup:

```bash
kubectl get pods -l run=traintrack
kubectl get deployment traintrack -o jsonpath='{.spec.template.spec.containers[0].image}'
```

Then verify the release actually reached users. The About page is
client-rendered, so `curl` on `/` will not show it — check the served JS bundle
instead:

```bash
curl -s --compressed http://traintrack.nyc/webclient.js | grep -c '2026-09-13.0'
```

`BUILD_LABEL` is compiled into the bundle, so finding the tag there proves the
new image is live and not a cached old one.

Browsers pick up the new bundle on their next page load: the HTML is served
`no-cache` and loads `/webclient.js?v=<hash of the bundle>`, so a new bundle
gets a new URL (see `PageType::SinglePage` in `src/server.rs`). Releases up to
and including `2026-12-12.0` served everything with a one-week cache, so a
browser could keep running the old JS for up to a week unless hard-refreshed.

### Rolling back

`revisionHistoryLimit: 5`, so the previous release is always available:

```bash
kubectl rollout undo deployment/traintrack
```

## Gotchas

### Docker ENTRYPOINT flags must match the Rust flags

This is the easiest way to take the site down, because nothing catches it until
pods are already crashlooping in production.

The server parses flags with `getopts`, which **panics on an unrecognized
flag**. The flags are hardcoded in the `ENTRYPOINT` of `Dockerfile` and
`build/feedproxy/Dockerfile`. Renaming or removing a flag in `src/main.rs` or
`src/feedproxy_main.rs` without updating the matching Dockerfile produces an
image that builds fine and then fails instantly at startup.

Local dev does not catch this: `frontend.sh` and `proxy.sh` pass their own flags
and never exercise the Dockerfile `ENTRYPOINT`.

Before building, diff the two sets:

```bash
grep -n '^\s*"--' Dockerfile build/feedproxy/Dockerfile
grep -n 'opts.optopt' src/main.rs src/feedproxy_main.rs
```

A quick way to prove an image is startable before deploying it — the container
should stay up rather than exit:

```bash
timeout 20 docker run --rm mrjones/traintrack-feedproxy:TAG --mta-api-key=fake
```

Exit code `124` (killed by `timeout`) means it started fine. Exit `101` is a
Rust panic — read the message, it names the offending flag.

For the frontend image, use `--proxy-url http://127.0.0.1:1` (fetch errors in
the log are expected). Its server runs as PID 1 and ignores the `SIGTERM` that
`timeout` forwards, so the command will not return on its own: after 20s,
`docker ps` and `docker stop` the container — still being up means it started.

Better still, smoke-test the exact release bundle by running the image against
a local `./proxy.sh --no_archive` (see
[Updating dependencies](#updating-dependencies)):

```bash
CID=$(docker run -d --rm --network host mrjones/traintrack:TAG --proxy-url http://localhost:3839)
(cd webclient && npm run smoke -- http://localhost:3837)
docker stop $CID
```

**Past instance, now fixed:** commit `a7b13bd` replaced `--root-directory` with
`--log-dir` in `src/feedproxy_main.rs` but left `build/feedproxy/Dockerfile`
passing `--root-directory /deploy`. That went unnoticed for over a year because
the feedproxy image was not rebuilt in that window; the running deployment was
still on `2023-05-02.2`, which predated the change. It surfaced the moment
`2026-09-13.0` was built. The Dockerfile now passes `--log-dir /deploy`, and the
broken `traintrack-feedproxy:2026-09-13.0` tag was deleted from GCR so it cannot
be deployed by accident.

### Do not ship uncommitted WIP

`buildimage.sh` builds the working tree, not `HEAD`. Uncommitted changes get
silently baked into the image. Check before building:

```bash
git status -s
```

Stash anything not meant for the release:

```bash
git stash push -m "not in this release" <paths>
```

### There are two GKE clusters

`kubectl config get-contexts` lists both. Production is
`gke_mrjones-gke_us-east1_cluster-2`. The older
`gke_mrjones-gke_us-central1-f_cluster-1` is *not* production — note that
`admin-kube.sh` still refers to `cluster-1`, so do not use it to set your
context. To point at production explicitly:

```bash
gcloud container clusters get-credentials cluster-2 --project mrjones-gke --region us-east1
```

### feedproxy is the least protected component

`feedproxy-kube.yaml` runs **1 replica with no liveness or readiness probe**,
unlike the frontend (2 replicas, liveness probe). Nothing automatically detects
a wedged feedproxy, and because there is no readiness probe the new pod receives
traffic the instant the container starts — before it has fetched any feeds. A
deploy therefore has a brief window of thin data.

After deploying it, confirm it is actually pulling feeds. Pick the *newest*
pod: during a rollout the old one is still listed (as `Terminating`), and
`items[0]` may be it.

```bash
POD=$(kubectl get pods -l run=traintrack-feedproxy --sort-by=.metadata.creationTimestamp -o jsonpath='{.items[-1:].metadata.name}')
kubectl logs $POD --tail=20          # expect "Fetching URL: https://api-endpoint.mta.info/..."
kubectl logs $POD | grep -c "Error archiving"   # expect 0; see "Feed archiving" below
```

Then confirm the frontend can see that data end to end — a station detail
response should come back non-empty:

```bash
curl -s -o /dev/null -w '%{http_code} %{size_download}\n' http://traintrack.nyc/api/station/127
```

**Known pre-existing error:** the log fills with
`ERROR status_fetcher_thread: Error fetching line status: HTTP error: 403 Forbidden`
(it was a `404` until late 2026, when the MTA changed how the dead URL
responds). The MTA line-status URL has been dead for a long time — this is
present on every release including `2023-05-02.2`, so it is not a sign of a bad
deploy. It does
mean the per-station service-status messages feature is not currently working.

### The webclient build breaks on missing dependencies

`webclient/package.json` has historically drifted out of sync with what the
source actually imports — commit `9afa6b2` ("updated all webclient dependencies")
pruned packages that are still referenced, and some were never listed at all.
Because releases are months apart, this only surfaces mid-build.

Three were restored during the `2026-09-13.0` release and are now pinned in
`package.json`:

| Package | Needed by | Symptom if missing |
| --- | --- | --- |
| `babel-loader` | `webpack.config.js` loader chain | `Can't resolve 'babel-loader'` |
| `es-cookie` | `src/recent-stations.ts` | `Can't resolve 'es-cookie'` |
| `@types/long` | `src/station-view.tsx` (`Long` type) | `TS2304: Cannot find name 'Long'` |

If the webpack step fails on an unresolved module, install the package with
`npm install --save` (or `--save-dev` for types/loaders) so it is captured in
`package.json` and `package-lock.json` rather than existing only in your local
`node_modules`.

### webpack is not on PATH

`buildimage.sh` invokes `./node_modules/.bin/webpack` from inside `webclient/`
rather than a bare `webpack`, because webpack is a local dev dependency and is
not installed globally.

### imagePullPolicy is IfNotPresent

`frontend-kube.yaml` sets `imagePullPolicy: IfNotPresent`, so **never reuse a
tag**. Pushing new content to an existing tag will not reliably roll out — nodes
that already cached that tag keep the old image. Always increment the version.

### Feed archiving

The prod feedproxy uploads every new feed snapshot to
`gs://traintrack-feeds-regional-testing` (project `mrjones-traintrack`, despite
the name the real archive) as `ttfeed-<feed id>-<feed timestamp>`. (`ttpredict`,
which analyzed it, was removed on 2026-12-13; it is in git history.) Expect about 5,000 objects (~0.27 GB) a day; the bucket has
no lifecycle rule, so it grows by roughly 100 GB a year.

It runs as `traintrack-feed-archiver@mrjones-traintrack.iam.gserviceaccount.com`,
whose only permission is `roles/storage.objectCreator` on that bucket — it can
add objects but not read, overwrite or delete them. Its key is the cluster
secret `traintrack-feed-archiver-key` (the creation command is at the top of
`feedproxy-kube.yaml`).

Confirm new objects are arriving (the prefix is the first six digits of the
current Unix time, a ~17-minute window):

```bash
P=$(date +%s | cut -c1-6)
for f in 1 2 16 21 26 31 36; do echo "feed $f: $(gcloud storage ls "gs://traintrack-feeds-regional-testing/ttfeed-$f-$P*" | wc -l)"; done
```

Upload failures are logged as `Error archiving feed N: GCS upload of feed N
failed: <status>`; they never stop feed fetching. Before 2026-12-13 they were
silently discarded, which is how archiving went unnoticed as stopped from
2026-09-14 (when a long-running archiver outside prod went away — the prod
feedproxy never archived until then) until 2026-12-13. That gap cannot be
backfilled.

To rotate the key: create a new JSON key for the service account, extract
`private_key` to a PEM file, replace the secret (`kubectl create secret generic
traintrack-feed-archiver-key --from-file=key.pem=... --dry-run=client -o yaml |
kubectl apply -f -`), restart the feedproxy (`kubectl rollout restart
deployment/traintrack-feedproxy`), then delete the old key with `gcloud iam
service-accounts keys delete`.

## Updating dependencies

How to fix a Dependabot / `npm audit` alert in `webclient/` and prove the
result works before releasing it.

### 1. Find the real fix version

```bash
cd webclient
npm audit                                   # what is vulnerable, and via what
npm view <package> dist-tags                # e.g. is there a patched 6.x?
```

Check each advisory's patched range rather than trusting `npm audit`'s
suggestion: `curl -s https://api.github.com/advisories/<GHSA-id>` shows
`vulnerable_version_range` and `first_patched_version` per package. A fix may
exist only on a newer major (react-router's GHSA-x8j4-g9rr-8j87 was never
patched on 6.x, which forced 6 → 7).

Prefer a release that is at least a week or two old over one published in the
last few days.

### 2. Upgrade on its own branch

One package (or tightly coupled group) per branch, so a regression points at
one change:

```bash
git checkout -b security/<package>
npm install <package>@^X.Y.Z        # updates package.json and package-lock.json
npm audit | grep -A6 <package>      # confirm the advisory is gone
```

For a major-version bump, `grep -rn` the source for the package's imports and
read its migration guide for each API actually used.

### 3. Build, unit test, smoke test

```bash
./node_modules/.bin/webpack --mode=production --config webpack-prod.config.js
npm test
```

If a test fails to load with `SyntaxError: Unexpected token 'export'` from a
file in `node_modules`, that package ships only as an ES module: add it to
`transformIgnorePatterns` in `jest.config.js`, as was done for `es-cookie`.

Then run the app locally and drive it in a real browser. In separate
terminals, from the repo root:

```bash
./proxy.sh --no_archive        # --no_archive: do not upload test fetches to GCS
./frontend.sh                  # serves webclient/dist/bin/webclient.js.gz
```

`frontend.sh` serves whatever webpack last built, so build first. The dev
config (`--config webpack-dev.config.js`) gives readable React errors.

```bash
cd webclient
npx playwright install chromium-headless-shell   # first time only
npm run smoke                                    # or: npm run smoke -- http://localhost:3838 /tmp/shots
```

`smoke/smoke.js` walks every route, clicks through line picker → line →
station → filter links, checks back/forward, and fails on any browser console
error or warning. Pass a directory as the second argument to save screenshots.
It needs live feeds from the proxy, so it will fail if the MTA is unreachable.

### When no upstream release fixes it

If the fix exists only in a newer major of a transitive dependency that its
parent pins (e.g. every jest release pins a vulnerable `glob`), force it with
`overrides` in `package.json`, scoped as narrowly as possible, and verify the
code path that uses it actually still works.

Current overrides (added 2026-12-13; dev tooling only, nothing ships):

| Override | Fixes | Remove when |
| --- | --- | --- |
| `glob` → 14.0.6 | GHSA-c6wh-w8c3-cv3g (jest 30 pins glob 10/13) | jest depends on glob ≥ 14.0.6 |
| `test-exclude` › `minimatch` → 11.0.10 | GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4 | test-exclude depends on minimatch ≥ 11.0.8 |

Both are exercised by `npx jest --coverage` (test-exclude and glob select the
files to instrument) — run it after touching either. To check whether an
override is still needed, delete it, `npm install`, and `npm audit`.

### 4. Commit, then release

Commit `package.json` and `package-lock.json` together, then follow the release
steps above.

## Secrets

Secrets already exist in the cluster and are not part of a normal release.
`frontend-kube.yaml` references `traintrack-google-creds` and
`traintrack-firebase-creds`; `feedproxy-kube.yaml` references
`traintrack-creds-api.mta.info` and the mounted `traintrack-feed-archiver-key`.
The commands that originally created them are recorded in the comments at the
top of each file.

`mrjones-traintrack-service-account-key` (the `traintrack-nyc` service account,
which has Owner on `mrjones-traintrack`) is no longer mounted by anything: the
frontend passed it via a flag it never read, and that was removed on
2026-12-13.

For local development secrets, see the "Secrets Management" section of
`README.md`.
