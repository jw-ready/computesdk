/**
 * What Heaven declares — sizes, regions, lifetime — without HTTP client or
 * operational modules. `index.ts` passes these to `defineProvider`;
 * `heavenMetadata` is published as `@computesdk/heaven/metadata` for callers
 * that only need to price, size or route. Keep SDK and runtime imports out of
 * this file.
 */

import { createInstanceSizeManager, createRegionManager, InstanceSizeError } from '@computesdk/provider';
import type {
  InstanceSizeManager,
  InstanceSizeResolver,
  LifetimeCapabilities,
  RegionManager,
  RegionResolver,
  PauseCapabilities,
} from '@computesdk/provider';

export interface HeavenConfig {
  /** Heaven API key; falls back to the HEAVEN_API_KEY environment variable. */
  apiKey?: string;
  /** Heaven's domain; falls back to HEAVEN_DOMAIN, then `heaven.dev`. */
  domain?: string;
  /** Pool new Computers are created in; falls back to HEAVEN_POOL. Needed when the key reaches several pools. */
  pool?: string;
  /** Organization, for a credential that belongs to several; falls back to HEAVEN_ORGANIZATION. An API key has one and needs none. */
  organization?: string;
  /** How long `create` waits for a Computer to be running, in ms (default 300000). */
  createTimeoutMs?: number;
}

// https://heaven.dev/docs/performance#latency: one region, Montreal, Canada.
export const heavenRegions: RegionResolver<HeavenConfig> = {
  support: () => ({ placement: 'fixed', regions: { 'ca-central': ['montreal'] } }),
};

// A Computer takes any whole vCPUs and memory up to its pool's, so every standard size is exact.
export const heavenSizes: InstanceSizeResolver<HeavenConfig> = (_config, profile, options) => {
  if (options?.cpu !== undefined || options?.memoryMiB !== undefined) {
    throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native Heaven cpu/memoryMiB');
  }
  return { status: 'supported', nativeOptions: { cpu: profile.vcpus, memoryMiB: profile.memoryMiB } };
};

// No cap on a Computer's life: it is deleted when asked.
export const heavenLifetime = {} as const;

/** What survives `pause`/`resume` (`provider.sandbox.pause`); `index.ts` declares the same. */
export const heavenPauseCapabilities: PauseCapabilities = { memory: true };

/**
 * The provider's declarations for a config, matching `heaven(config)`: `sizes`,
 * `regions`, `sandbox.lifetime` and `sandbox.pause`, built the same way `defineProvider` builds
 * them, without operational modules.
 */
export function heavenMetadata(config: HeavenConfig = {}): {
  readonly name: string;
  readonly sizes: InstanceSizeManager;
  readonly regions: RegionManager;
  readonly sandbox: { readonly lifetime?: LifetimeCapabilities; readonly pause?: PauseCapabilities };
} {
  return {
    name: 'heaven',
    sizes: createInstanceSizeManager(config, heavenSizes),
    regions: createRegionManager(config, heavenRegions),
    sandbox: { lifetime: { ...heavenLifetime, extendable: false }, pause: heavenPauseCapabilities },
  };
}

/** Project sandboxes use project keys and immutable sizes. */
export interface HeavenRuntimeConfig {
  /** Defaults to HEAVEN_API_KEY. */
  apiKey?: string;
  /** Hostname only. Defaults to HEAVEN_DOMAIN or heaven.dev. */
  domain?: string;
  /** How long to wait for a create ticket, in milliseconds. */
  createTimeoutMs?: number;
}

export const runtimeSizes: InstanceSizeResolver<HeavenRuntimeConfig> = (_config, profile, options) => {
  if (options?.size !== undefined) {
    throw new InstanceSizeError('conflict', 'Cannot combine sizeClass with a Heaven size.');
  }
  if (options?.snapshotId !== undefined) {
    return { status: 'unsupported', reason: 'A Heaven snapshot retains its original size.' };
  }
  const sizes: Partial<Record<string, string>> = { lg: 'small', xl: 'medium', '2xl': 'large' };
  const size = sizes[profile.sizeClass];
  return size
    ? { status: 'supported', nativeOptions: { size } }
    : { status: 'unsupported', reason: `No matching Heaven size for ${profile.sizeClass}.` };
};

export const runtimeLifetime = { defaultMs: 3_600_000 };

export function heavenRuntimeMetadata(config: HeavenRuntimeConfig = {}) {
  return {
    name: 'heaven',
    sizes: createInstanceSizeManager(config, runtimeSizes),
    regions: createRegionManager(config),
    sandbox: { lifetime: { ...runtimeLifetime, extendable: false }, pause: heavenPauseCapabilities },
  };
}
