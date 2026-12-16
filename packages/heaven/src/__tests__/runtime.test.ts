import { afterEach, describe, expect, it, vi } from 'vitest';
import { heaven, heavenRuntime, heavenRuntimeMetadata } from '../index';

const key = 'hprj_test';
const project = () => heavenRuntime({ apiKey: key, domain: 'project.test' });
const running = { sandbox: 's1', ticket: 't1', phase: 'running', pending: false };
const queued = { ...running, phase: 'queued', pending: true };
const closed = { ...running, phase: 'closed', outcome: 'destroyed' };
const denied = () => Response.json({ error: 'Forbidden', code: 'forbidden' }, { status: 403 });

function route(handler: (path: string, data: Record<string, string>, request: Request) => Response | Promise<Response>) {
  const seen: Request[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit) => {
    const request = new Request(input, init);
    seen.push(request);
    const url = new URL(request.url);
    if (url.host !== 'project.test' || request.headers.get('authorization') !== `Bearer ${key}`) return denied();
    const data = request.headers.get('content-type') === 'application/json' ? await request.clone().json() : {};
    return handler(`${request.method} ${url.pathname}`, data, request);
  });
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Heaven Runtime with the published SDK', () => {
  it('keeps credential types and resource settings separate before any request', async () => {
    const seen = route(denied);
    await expect(heaven({ apiKey: key }).instances.list()).rejects.toThrow('heavenRuntime');
    await expect(heavenRuntime({ apiKey: 'legacy' }).instances.list()).rejects.toThrow('project key');
    const mixed = { apiKey: key, pool: 'old' };
    expect(() => heavenRuntime(mixed)).toThrow('pool');
    for (const options of [{ pool: 'old' }, { cpu: 4 }, { templateId: 'old' }, { sizeClass: 'xs' as const },
      { snapshotId: 's', size: 'small' }, { timeout: 1500 }, { outbound: 'unknown' }]) {
      await expect(project().instances.create(options)).rejects.toThrow();
    }
    expect(seen).toHaveLength(0);
  });

  it('uses the same sizing and lifetime declarations without the client', () => {
    const metadata = heavenRuntimeMetadata();
    for (const size of ['md', 'lg', 'xl', '2xl'] as const) {
      expect(metadata.sizes.resolve(size)).toEqual(project().sizes.resolve(size));
    }
    expect(metadata.sandbox.lifetime).toEqual(project().sandbox?.lifetime);
    expect(metadata.regions.support()).toEqual(project().regions.support());
  });

  it('follows one ticket and job, delivers a nonzero result and destroys the accepted ID', async () => {
    let job = '';
    let deleted = false;
    const seen = route((path, data) => {
      switch (path) {
        case 'POST /v1/sandboxes': return Response.json(queued, { status: 202 });
        case 'GET /v1/sandbox-tickets/t1': return Response.json(running);
        case 'POST /v1/sandboxes/s1/exec':
          job = data.job;
          return Response.json({ sandbox: 's1', job, pending: true }, { status: 202 });
        case `GET /v1/sandboxes/s1/jobs/${job}`:
          return Response.json({ job, sandbox: 's1', output: Buffer.from('failed').toString('base64'), exit_code: 7 });
        case 'GET /v1/sandboxes/s1': return Response.json(running);
        case 'DELETE /v1/sandboxes/s1':
          deleted = true;
          return Response.json(closed);
        default: return denied();
      }
    });
    vi.stubEnv('HEAVEN_API_KEY', key);
    vi.stubEnv('HEAVEN_DOMAIN', 'project.test');
    const box = await heavenRuntime().instances.create({ timeout: 60_000, sizeClass: 'lg', outbound: 'off' });
    expect(box.instanceId).toBe('s1');
    expect(await seen[0].json()).toEqual({ seconds: 60, size: 'small', outbound: 'off' });
    expect(await box.runCommand('exit 7')).toMatchObject({ stdout: 'failed', stderr: '', exitCode: 7 });
    expect(await box.getInfo()).toMatchObject({ id: 's1', status: 'running', timeout: 60_000 });
    await box.destroy();
    expect(deleted).toBe(true);
    expect(seen.filter(r => r.method === 'POST')).toHaveLength(2);
    expect(seen.find(r => r.url.endsWith('/exec'))?.headers.get('idempotency-key')).toBe(job);
  });

  it('streams combined output across UTF-8 boundaries without starting a second job', async () => {
    const bytes = Buffer.from('café');
    let output = '';
    const seen = route((path, data, req) => {
      if (path === 'POST /v1/sandboxes') return Response.json(running);
      if (path === 'POST /v1/sandboxes/s1/exec') return Response.json({ job: data.job, pending: true });
      if (path.endsWith('/logs')) {
        const offset = Number(new URL(req.url).searchParams.get('offset'));
        const end = offset === 0 ? bytes.length - 1 : bytes.length;
        return Response.json({ next: end, pending: end < bytes.length, output: bytes.subarray(offset, end).toString('base64') });
      }
      if (path.startsWith('GET /v1/sandboxes/s1/jobs/')) {
        if (output !== 'café') return denied();
        return Response.json({ job: path.split('/').pop(), exit_code: 0, output: bytes.toString('base64') });
      }
      return denied();
    });
    const box = await project().instances.create();
    const result = await box.runCommand('echo café', { onStdout: part => { output += part; } });
    expect(output).toBe('café');
    expect(result.stdout).toBe('café');
    expect(seen.filter(r => r.url.endsWith('/exec'))).toHaveLength(1);
  });

  it('reuses the same request after a lost create response', async () => {
    let attempts = 0;
    const seen = route(path => {
      if (path !== 'POST /v1/sandboxes') return denied();
      if (++attempts === 1) throw new Error('lost reply');
      return Response.json(running);
    });
    expect((await project().instances.create({ snapshotId: 'base' })).instanceId).toBe('s1');
    expect(attempts).toBe(2);
    const requestID = seen[0].headers.get('idempotency-key');
    expect(requestID).toBeTruthy();
    expect(seen[1].headers.get('idempotency-key')).toBe(requestID);
    expect(await seen[0].text()).toBe(await seen[1].text());
  });

  it('cancels a queued ticket on timeout and cleans up if dispatch won the race', async () => {
    let dispatched = false;
    let deleted = false;
    route(path => {
      switch (path) {
        case 'POST /v1/sandboxes': return Response.json(queued, { status: 202 });
        case 'GET /v1/sandbox-tickets/t1': return Response.json(dispatched ? running : queued);
        case 'POST /v1/sandbox-tickets/t1/cancel':
          dispatched = true;
          return Response.json({ error: 'dispatched', code: 'conflict' }, { status: 409 });
        case 'DELETE /v1/sandboxes/s1':
          deleted = true;
          return Response.json(closed);
        default: return denied();
      }
    });
    const provider = heavenRuntime({ domain: 'project.test', apiKey: key, createTimeoutMs: 10 });
    await expect(provider.instances.create()).rejects.toMatchObject({ name: 'SandboxTimeout' });
    expect(deleted).toBe(true);
  });

  it('does not report a forbidden sandbox as missing', async () => {
    route(path => path.endsWith('/missing')
      ? Response.json({ code: 'not_found', error: 'missing' }, { status: 404 }) : denied());
    await expect(project().instances.getById('missing')).resolves.toBeNull();
    await expect(project().instances.getById('other')).rejects.toMatchObject({ status: 403 });
  });

  it('reconnects by ID, transfers UTF-8 and requires memory on pause', async () => {
    let saved = false;
    let content = '';
    const requests = route(async (path, data, req) => {
      switch (path) {
        case 'GET /v1/sandboxes': return Response.json({ sandboxes: [running] });
        case 'GET /v1/sandboxes/s1': return Response.json(running);
        case 'POST /v1/sandboxes/s1/files':
          content = await req.text();
          return Response.json({ bytes: Buffer.byteLength(content) });
        case 'GET /v1/sandboxes/s1/files': return new Response(content, { headers: { 'Content-Type': 'application/octet-stream' } });
        case 'POST /v1/sandboxes/s1/suspend':
          return Response.json({ ...closed, outcome: 'suspended', persistence: saved ? 'memory' : 'files' });
        case 'POST /v1/sandboxes/s1/resume': return Response.json({ ...running, ticket: 't2' });
        case 'POST /v1/sandboxes/s1/previews': return Response.json({ ...data, url: 'https://private.test' });
        default: return denied();
      }
    });
    const api = project();
    const [first] = await api.instances.list();
    const box = (await api.instances.getById(first.instanceId))!;
    await box.filesystem.writeFile('/work/hello', 'café');
    expect(await box.filesystem.readFile('/work/hello')).toBe('café');
    expect(await box.getUrl({ port: 3000 })).toBe('https://private.test');
    expect(await requests.find(r => r.url.endsWith('/previews'))?.json()).toEqual({ port: 3000, visibility: 'private' });
    await expect(box.pause!()).rejects.toMatchObject({ name: 'SandboxFailed' });
    saved = true;
    await box.pause!();
    await box.resume!();
    expect(box.getInstance().sandbox.ticket).toBe('t2');
  });
});
