import { heaven, heavenRuntime } from '../index';
import type { HeavenConfig } from '../index';

/** Only exercise the matching live service when the test process has a key. */
export const live = !!process.env.HEAVEN_API_KEY;

export function testProvider(config: HeavenConfig = {}) {
  const key = config.apiKey ?? process.env.HEAVEN_API_KEY;
  return key && !key.startsWith('hprj_') ? heaven(config) : heavenRuntime(config);
}
