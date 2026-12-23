import { TargetConfigSchema, type RagTargetAdapter, type TargetConfig } from '../types.js';
import { GenericHttpAdapter } from './genericHttpAdapter.js';
import { PermissionRagAdapter } from './permissionRagAdapter.js';

export { GenericHttpAdapter } from './genericHttpAdapter.js';
export { PermissionRagAdapter } from './permissionRagAdapter.js';

export function createAdapter(rawConfig: TargetConfig | unknown): RagTargetAdapter {
  const config = TargetConfigSchema.parse(rawConfig);
  if (config.type === 'permission-rag') {
    return new PermissionRagAdapter(config);
  }
  return new GenericHttpAdapter(config);
}
