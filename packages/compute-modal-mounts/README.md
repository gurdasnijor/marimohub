# @marimo-hub/compute-modal-mounts

An external compute library (`apiVersion: 1`) for MarimoHub: the built-in Modal backend, with
Modal Volumes, cloud bucket mounts, environment variables and secrets added to the sandboxes that
need them. By default those are the sandboxes whose compute profile has a GPU. Every other sandbox
is created exactly as the built-in `modal` backend creates it.

```sh
pnpm --filter @marimo-hub/compute-modal-mounts build   # dist/index.mjs, one self-contained file
```

Mount the file in the Hub's container and select it:

```sh
MARIMOHUB_COMPUTE_BACKEND=library
MARIMOHUB_COMPUTE_LIBRARY=/etc/marimohub/compute-modal-mounts.mjs
```

The bundle carries its own copy of the built-in backend, core and the Modal SDK (0.11.2), so it
does not depend on the Modal SDK version of the Hub image it runs in.

## Configuration

The built-in Modal backend's variables apply unchanged: `MARIMOHUB_COMPUTE_MODAL_TOKEN_ID`,
`MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET`, `MARIMOHUB_COMPUTE_MODAL_ENVIRONMENT`,
`MARIMOHUB_COMPUTE_MODAL_APP_NAME`, `MARIMOHUB_COMPUTE_MODAL_SECRETS` (every sandbox), and
`MARIMOHUB_COMPUTE_IMAGE` (registry references or `modal://name:tag`; the first is the default).

| Variable                                | Example                                                                               | Meaning                                                                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `MARIMOHUB_COMPUTE_MODAL_VOLUMES`       | `/weights=model-weights;rw;v2`                                                        | `path=volume;ro\|rw[;v1\|v2]`, comma-separated. `ro` or `rw` is required; the version defaults to v2.                            |
| `MARIMOHUB_COMPUTE_MODAL_BUCKET_MOUNTS` | `/bucket=agent-ui-media;endpoint=https://….r2.cloudflarestorage.com;secret=zinnia-r2` | `path=bucket[;endpoint=https-origin][;secret=name][;prefix=key/prefix/][;ro]`, comma-separated. Read-write unless `ro`.          |
| `MARIMOHUB_COMPUTE_MODAL_MOUNT_ENV`     | `HF_HOME=/weights/huggingface,H3_BUCKET=/bucket`                                      | `KEY=value`, comma-separated; values cannot contain commas. Keys cannot start with `MARIMOHUB_`.                                 |
| `MARIMOHUB_COMPUTE_MODAL_MOUNT_SECRETS` | `zinnia-r2`                                                                           | Modal secrets injected as environment variables, after `MARIMOHUB_COMPUTE_MODAL_SECRETS`.                                        |
| `MARIMOHUB_COMPUTE_MODAL_MOUNT_WHEN`    | `gpu`                                                                                 | Which new sandboxes get all of the above: `gpu` (default; the profile has a GPU), `always`, or `image:<substring>` of the image. |

A GPU sandbox also runs with `runtime: 'gvisor'`. The Modal SDK sends any sandbox with a GPU to
its V1 API; this adapter sets no option that selects V2 or Persistent sandboxes.

Every value is parsed when the Hub starts, and a malformed one stops it. A mount path must be
absolute and normalized, and may not equal, contain or sit inside another mount, the kernel's
working directory (`MARIMOHUB_COMPUTE_WORKDIR`, default `/workspace`), `/opt/marimohub` or
`/var/run/marimohub`.

The Hub's startup check (`healthCheck`) looks up the Modal app, every secret and every volume, and
names the one that is missing. A bucket is not checked: the adapter never reads the secret's
values. A wrong bucket name or key fails the first mounted sandbox.

## Profiles

The adapter declares `computeProfiles` and `gpuProfiles`, so `MARIMOHUB_COMPUTE_PROFILES` applies.
For example `small:cpu=1;mem=2Gi,h3:cpu=8;mem=32Gi;gpu=B200`: the first profile is the default,
and a notebook (or an editor, with `MARIMOHUB_COMPUTE_PROFILE_OVERRIDE=editors`) picks `h3` for a
B200 with the mounts. The image is chosen separately: a GPU notebook also picks its GPU image under
**Change base image**.

## For notebook authors

- A bucket mount cannot rename a file, append to one or seek back within one while writing, so a
  file is written whole. Libraries that write in place need the bucket's `s3://` URI instead of
  the mount: LanceDB, for one, must use `s3://bucket/…` with the endpoint and the keys the secret
  provides (`AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`).
- A read-write volume is committed in the background every few seconds and when the sandbox
  stops, so a model a kernel downloads into `HF_HOME` on the volume is there for the next kernel.
  A file being written is visible to other kernels before it is whole: download to a temporary
  name and rename it (`huggingface_hub` does). A read-only volume rejects every write, `mkdir`
  included.
- The mounts are fixed when a sandbox is created. A running kernel keeps the mounts it started
  with after the configuration changes; stop its session (or let the Hub reap it when idle) and
  start it again to get the new ones.

## Rolling out a change

Changing any of these variables restarts the Hub. Sessions already running keep their sandboxes
and mounts; a reopened notebook whose sandbox is still alive reconnects to it as it is. To apply a
change to a notebook now, stop its session and start a new one.

## What is not supported

`mountBucket()` (the Hub's per-session bucket mount) is not implemented, as in the built-in
backend; the Hub falls back to copying files.

## Live check

Run on 2026-12-02 in Modal environment `dev` against the built bundle, with the `h3` kernel image
(`modal://marimo-kernel-h3:py313-marimo0252-dd1c16d7b022`), the mounts above and a T4 standing in
for the B200:

```text
healthCheck ok
GPU sandbox (T4) ready in 3.0 s
$ nvidia-smi --query-gpu=name --format=csv,noheader
Tesla T4
$ ls /bucket/marimo-standalone-h3
clips depth documents jobs lance-pilot media migration people proof recast
$ env | grep -E '^(HF_HOME|H3_BUCKET|H3_WEIGHTS|AWS_ENDPOINT_URL_S3)='; env | grep -c '^AWS_ACCESS_KEY_ID='
HF_HOME=/weights/huggingface  H3_BUCKET=/bucket  H3_WEIGHTS=/weights  AWS_ENDPOINT_URL_S3=https://….r2.cloudflarestorage.com
1
$ echo probe > /bucket/marimo-standalone-h3/tmp/probe-….txt; cat …; rm …
probe   (and gone after rm)
$ /opt/marimohub/venv/bin/python -c 'import marimo, torch, onnxruntime; …'
0.25.2 2.15.0+cu132 True ['TensorrtExecutionProvider', 'CUDAExecutionProvider', 'CPUExecutionProvider']
GPU sandbox destroyed
CPU sandbox (default profile): ls: cannot access '/bucket' / '/weights'; no mount env
```

`/weights` read-write: a file written in a mounted sandbox was listed by `modal volume ls` from
outside 5 s later while the sandbox ran, and after it was destroyed. With `ro`, `touch` fails with
`Read-only file system`.

In the Hub 0.7.2 image, the bundle loads, its profiles are offered, and a misspelled volume stops
the startup check with `Modal volume "model-weights-typo" (for /weights) does not exist in
environment "dev"`.
