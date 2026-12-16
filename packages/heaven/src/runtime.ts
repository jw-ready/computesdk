import { defineProvider, ShellFileSystem } from '@computesdk/provider';
import type { Sandbox, SandboxCreateOptions, Sandboxes } from '@heavendotdev/sdk';
import type { CommandResult, CreateInstanceOptions, RunCommandOptions } from 'computesdk';
import { commandText } from './commands';
import { heavenPauseCapabilities, runtimeLifetime, runtimeSizes, type HeavenRuntimeConfig } from './metadata';

export interface HeavenRuntimeInstance {
  sandbox: Sandbox;
  api: Sandboxes;
  seconds?: number;
}

async function project(config: HeavenRuntimeConfig): Promise<Sandboxes> {
  const { apiKey, domain } = config;
  if (!apiKey?.startsWith('hprj_')) {
    throw new Error('Set HEAVEN_API_KEY to a Heaven project key. See https://heaven.dev/docs/keys.');
  }
  // The released SDK is ESM-only. Keep the CommonJS entry point usable on Node 20.
  const { Heaven } = await import('@heavendotdev/sdk');
  return new Heaven({ apiKey, baseUrl: `https://${domain}` }).sandboxes;
}

function wrap(api: Sandboxes, sandbox: Sandbox, seconds?: number) {
  return { instanceId: sandbox.id, instance: { sandbox, api, seconds } };
}

function launch(options: CreateInstanceOptions = {}): SandboxCreateOptions {
  for (const key of ['pool', 'organization', 'image', 'templateId', 'setupScript', 'tags', 'metadata', 'env', 'envs',
    'cpu', 'cpus', 'vcpus', 'cpuLimit', 'memory', 'memoryMiB', 'memMiB', 'memoryMb', 'diskGiB', 'resources',
    'gpu', 'region', 'volumes', 'nested', 'deploymentPlan', 'vmTier', 'launch_parameters']) {
    if (options[key] !== undefined) throw new Error(`Heaven Runtime does not accept ${key}.`);
  }
  const { size, name, snapshotId: snapshot, timeout, outbound, budgetMicros } = options;
  if (snapshot !== undefined && (typeof snapshot !== 'string' || !snapshot)) throw new Error('Use a named Heaven snapshot.');
  if (size !== undefined && !['small', 'medium', 'large'].includes(size)) throw new Error('Unknown Heaven sandbox size.');
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout % 1000 !== 0)) {
    throw new Error('Use a positive whole number of seconds for timeout, expressed in milliseconds.');
  }
  if (snapshot !== undefined && (size !== undefined || outbound !== undefined)) {
    throw new Error('A snapshot keeps its size and outbound policy.');
  }
  if (outbound !== undefined && outbound !== 'off' && outbound !== 'integrations') {
    throw new Error('Choose off or integrations for outbound, or omit it.');
  }
  return { name, size, snapshot, outbound, budgetMicros, seconds: timeout === undefined ? undefined : timeout / 1000 };
}

async function find(api: Sandboxes, id: string): Promise<Sandbox | null> {
  try {
    const box = await api.connect(id);
    return box.status.outcome === 'destroyed' ? null : box;
  } catch (error) {
    const { HeavenError } = await import('@heavendotdev/sdk');
    if (error instanceof HeavenError && error.status === 404) return null;
    throw error;
  }
}

async function cleanup(api: Sandboxes, accepted: Sandbox) {
  let current = await api.ticket(accepted.ticket);
  if (current.status.phase === 'queued') {
    try {
      await current.cancel();
      return;
    } catch (error) {
      const { HeavenError } = await import('@heavendotdev/sdk');
      if (!(error instanceof HeavenError && error.status === 409)) throw error;
      current = await api.ticket(accepted.ticket);
    }
  }
  if (current.id !== accepted.id) throw new Error('Heaven returned a different sandbox for the accepted ticket.');
  if (current.status.phase !== 'closed' || current.status.persistence) await current.delete();
}

async function run(
  { sandbox, seconds }: HeavenRuntimeInstance,
  command: string,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const start = Date.now();
  const job = await sandbox.exec(commandText(command, options), { wait: false });
  const timeoutMs = (seconds ? seconds * 1000 : runtimeLifetime.defaultMs) + 5000;
  // Heaven combines stdout and stderr. Decode across chunk boundaries.
  if (options.onStdout) {
    const decoder = new TextDecoder();
    for await (const chunk of job.stream(0, { signal: AbortSignal.timeout(timeoutMs) })) {
      const text = decoder.decode(chunk, { stream: true });
      if (text) options.onStdout(text);
    }
    const tail = decoder.decode();
    if (tail) options.onStdout(tail);
  }
  const result = await job.wait({ timeoutMs });
  return { stdout: result.text, stderr: '', exitCode: result.exitCode!, durationMs: Date.now() - start };
}

const shell = (instance: HeavenRuntimeInstance) => new ShellFileSystem((cmd, options) => run(instance, cmd, options));

const buildRuntime = defineProvider<HeavenRuntimeInstance, HeavenRuntimeConfig>({
  name: 'heaven',
  sizes: runtimeSizes,
  methods: {
    instances: {
      create: async (config, options) => {
        const request = launch(options);
        const api = await project(config);
        // Once accepted, follow this ticket only. Never resubmit a create after a lost reply.
        const accepted = await api.create({ ...request, wait: false });
        try {
          const ready = await accepted.wait({ timeoutMs: config.createTimeoutMs ?? 300_000, signal: options?.signal });
          return wrap(api, ready, request.seconds);
        } catch (error) {
          try {
            await cleanup(api, accepted);
          } catch (failure) {
            throw Object.assign(
              new Error(`Check Heaven sandbox ${accepted.id}, ticket ${accepted.ticket}. Cleanup failed.`),
              { cause: error, cleanupError: failure },
            );
          }
          throw error;
        }
      },
      getById: async (config, id) => {
        const api = await project(config);
        const box = await find(api, id);
        return box ? wrap(api, box) : null;
      },
      list: async config => {
        const api = await project(config);
        return (await api.list()).filter(box => box.status.outcome !== 'destroyed').map(box => wrap(api, box));
      },
      destroy: async (config, id) => {
        const box = await find(await project(config), id);
        if (box) await box.delete();
      },
      runCommand: run,
      streamCommand: run,
      getInfo: async ({ api, sandbox, seconds }) => {
        const { status, createdAt } = await api.connect(sandbox.id);
        return {
          id: sandbox.id,
          provider: 'heaven',
          status: status.phase === 'running' ? 'running' : status.phase === 'failed' || status.outcome === 'failed' ? 'error' : 'stopped',
          createdAt: createdAt ? new Date(createdAt) : new Date(0),
          timeout: seconds ? seconds * 1000 : 0,
          metadata: { phase: status.phase, ticket: status.ticket, persistence: status.persistence, deadline: status.deadline },
        };
      },
      getUrl: async ({ sandbox }, { port, protocol = 'https', public: publish, label }) => {
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Heaven preview port.');
        if (protocol !== 'https' || label !== undefined) throw new Error('Use an HTTPS preview without a label.');
        const preview = await sandbox.preview(port, { visibility: publish === true ? 'public' : 'private' });
        if (!preview.url || preview.pending) throw new Error('The Heaven preview is not ready.');
        return preview.url;
      },
      pause: async instance => { instance.sandbox = await instance.sandbox.suspend(); },
      resume: async instance => {
        instance.sandbox = await instance.sandbox.resume({ seconds: instance.seconds });
      },
      pauseCapabilities: heavenPauseCapabilities,
      lifetime: runtimeLifetime,
      filesystem: {
        readFile: async ({ sandbox }, path) => new TextDecoder().decode(await sandbox.readFile(path)),
        writeFile: async ({ sandbox }, path, content) => {
          const bytes = new TextEncoder().encode(content);
          if (await sandbox.writeFile(path, bytes) !== bytes.length) throw new Error('Incomplete Heaven file upload.');
        },
        mkdir: (instance, path) => shell(instance).mkdir(path),
        readdir: (instance, path) => shell(instance).readdir(path),
        exists: (instance, path) => shell(instance).exists(path),
        remove: (instance, path) => shell(instance).remove(path),
      },
      getInstance: instance => instance,
    },
  },
});

/** Connect to Heaven Runtime with a project key. No fallback to the legacy pool service. */
export function heavenRuntime(config: HeavenRuntimeConfig = {}) {
  if ('pool' in config || 'organization' in config) throw new Error('Heaven Runtime uses a project key. Remove pool and organization.');
  if (config.createTimeoutMs !== undefined && (!Number.isSafeInteger(config.createTimeoutMs) || config.createTimeoutMs < 1)) {
    throw new Error('createTimeoutMs must be a positive integer.');
  }
  return buildRuntime({
    ...config,
    apiKey: config.apiKey ?? process.env.HEAVEN_API_KEY,
    domain: config.domain ?? process.env.HEAVEN_DOMAIN ?? 'heaven.dev',
  });
}
