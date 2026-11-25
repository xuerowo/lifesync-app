// src/platform/cloudConfigPlugin.ts 的型別要和原生端 secure/ 的 Kotlin 一致（錯誤代號、讀不出來的原因、外掛名稱）。
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { cloudConfigErrorCode } from '../src/platform/cloudConfigPlugin.ts';

const projectRoot = path.resolve(import.meta.dirname, '..');
const secureDir = path.join(projectRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'lifesync', 'app', 'secure');
const read = (file: string) => fs.readFileSync(file, 'utf8');
const plugin = read(path.join(secureDir, 'CloudConfigPlugin.kt'));
const envelope = read(path.join(secureDir, 'SecureEnvelope.kt'));
const store = read(path.join(secureDir, 'SecureStore.kt'));
const types = read(path.join(projectRoot, 'src', 'platform', 'cloudConfigPlugin.ts'));

const tsUnion = (name: string) =>
  [...(types.match(new RegExp(`export type ${name} =([\\s\\S]*?);`))?.[1] ?? '').matchAll(/'([A-Za-z_]+)'/g)].map((m) => m[1]).sort();
/** Kotlin `object <name> { const val X = "value" ... }` 裡的值 */
const kotlinConstants = (source: string, objectName: string) => {
  const body = source.match(new RegExp(`object ${objectName} \\{([\\s\\S]*?)\\n\\}`))?.[1] ?? '';
  return [...body.matchAll(/const val [A-Z_]+ = "([A-Za-z_]+)"/g)].map((m) => m[1]);
};

describe('LifeSyncCloudConfig 的型別和 Kotlin 一致', () => {
  it('外掛名稱', () => {
    expect(plugin).toContain('@CapacitorPlugin(name = "LifeSyncCloudConfig")');
    expect(types).toContain("registerPlugin<LifeSyncCloudConfigPlugin>('LifeSyncCloudConfig')");
  });

  it('錯誤代號', () => {
    const kotlin = kotlinConstants(plugin, 'CloudConfigErrorCode').sort();
    expect(kotlin.length).toBeGreaterThan(4);
    expect(kotlin).toEqual(tsUnion('CloudConfigErrorCode'));
  });

  it('讀不出來的原因', () => {
    const fromEnvelope = kotlinConstants(envelope, 'EnvelopeFailure');
    const fromStore = [...store.matchAll(/ReadResult\.Unreadable\("([A-Za-z]+)"\)/g)].map((m) => m[1]);
    expect(fromEnvelope.length).toBeGreaterThan(3);
    expect([...new Set([...fromEnvelope, ...fromStore])].sort()).toEqual(tsUnion('UserConfigUnreadableReason'));
  });

  it('cloudConfigErrorCode 只認得這個外掛的代號', () => {
    expect(cloudConfigErrorCode({ code: 'NOT_CONFIGURED' })).toBe('NOT_CONFIGURED');
    expect(cloudConfigErrorCode({ code: 'NOT_FOUND' })).toBeUndefined();
    expect(cloudConfigErrorCode('NOT_CONFIGURED')).toBeUndefined();
  });
});
