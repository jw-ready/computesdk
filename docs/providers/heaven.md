---
description: Fast, reliable, and cheap sandboxes for coding agents.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
  outline:
    visible: true
  pagination:
    visible: true
  metadata:
    visible: true
  tags:
    visible: true
  actions:
    visible: true
---

# Heaven

Fast, reliable, and cheap sandboxes for coding agents.

Give each agent a Linux VM on [Heaven](https://heaven.dev). Run a test, retrieve its output after a disconnect and pause the sandbox to keep its files and processes.

## Installation

```bash
npm install @computesdk/heaven
```

Set `HEAVEN_API_KEY` to a [project key](https://heaven.dev/docs/keys#permissions) in a [funded project](https://heaven.dev/docs/spending). The example needs `create`, `status`, `exec`, `result`, `cancel` and `destroy`. For a private deployment, set `HEAVEN_DOMAIN` to its API hostname. The default is `heaven.dev`.

## Run a command

```typescript
import { heavenRuntime } from '@computesdk/heaven';

const compute = heavenRuntime();
const sandbox = await compute.instances.create({ timeout: 60_000 });
try {
  const result = await sandbox.runCommand('uname -s');
  if (result.exitCode !== 0) throw new Error(result.stdout);
  console.log(result.stdout.trim());
} finally {
  await sandbox.destroy();
}
```

The running limit is 60 seconds in this example. A command finishing or a client disconnecting leaves the sandbox running. Heaven bills by the second while it runs. [Review prices and spending caps](https://heaven.dev/docs/spending#prices).

## Reconnect to a job

For a job that should survive a disconnect, create the sandbox outside an automatic cleanup block. Save both IDs before disconnecting. After reconnecting, look up the same job instead of submitting it again.

```typescript
const worker = await compute.instances.create({ timeout: 300_000 });
const { sandbox: box } = worker.getInstance();
const job = await box.exec('uname -s', { wait: false });
const ids = { sandbox: box.id, job: job.job };

// In a later session with the same project
const instance = await compute.instances.getById(ids.sandbox);
if (!instance) throw new Error('Sandbox no longer exists');
try {
  const result = await instance.getInstance().sandbox.result(ids.job);
  console.log((await result.wait()).text);
} finally {
  await instance.destroy();
}
```

## Runtime options

- `heavenRuntime({ apiKey, domain, createTimeoutMs })` overrides the key, hostname or local startup wait. The default wait is five minutes. If the wait fails after acceptance, the provider attempts to cancel the ticket or delete its sandbox. A cleanup error identifies the ticket to check.
- `instances.create({ name, size, timeout, outbound, budgetMicros })` accepts an optional name, `small`, `medium` or `large` size, and a run limit in milliseconds divisible by 1,000. The standard size classes `lg`, `xl` and `2xl` match those sizes. Placement is automatic. Choose `outbound: 'off'` or `'integrations'` to restrict network access. Set `budgetMicros` to cap lifetime compute in US microdollars.
- `instances.create({ snapshotId })` boots a fresh copy of a [named disk snapshot](https://heaven.dev/docs/sandboxes#snapshots). It retains the snapshot’s size and network policy. Review any credentials saved on disk before copying it.
- `sandbox.runCommand` accepts `cwd`, `env`, `timeout` and `background`. Heaven combines output in `stdout`. Live `onStdout` requires `logs` permission. A nonzero exit is reported in `exitCode`.
- `sandbox.filesystem` reads and writes UTF-8 text, up to 1 MiB per call. Use `files` permission and keep work in `/work`. Directory operations use the shell.
- `sandbox.pause()` saves memory and files. `sandbox.resume()` restores the processes. These calls require `suspend` and `resume`. A refused memory save is reported to the caller. Use the [native SDK](https://heaven.dev/docs/sdks#typescript) for nested VMs, file-only stops, templates and snapshot management.
- `sandbox.getUrl({ port: 3000 })` requests a private HTTPS preview. `public: true` explicitly requests public access. [Review preview permissions](https://heaven.dev/docs/previews).
- For sizing and routing without the client SDK, import `heavenRuntimeMetadata` from `@computesdk/heaven/metadata`.

## Legacy Computers

The original `heaven()` factory and `heavenMetadata` describe the Pools service only. They cannot use project keys. Use `heavenRuntime()` for new work and remove pool and organization settings. A Computer name, API key, image or old snapshot ID does not transfer. [Export old work](https://pools.heaven.dev/docs/snapshots#export) before Pools closes on December 23, 2026.
