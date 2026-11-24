import path from 'path';
import { describe, expect, it } from 'vitest';
import { cleanEnvPath, envValue, findJavaHome, findSdkDir, localPropertiesContent } from '../scripts/android-gradle.ts';

describe('cleanEnvPath', () => {
  it('去掉前後空白與成對的引號', () => {
    expect(cleanEnvPath('"C:\\Users\\me\\Android\\Sdk"')).toBe('C:\\Users\\me\\Android\\Sdk');
    expect(cleanEnvPath("  '/opt/sdk'  ")).toBe('/opt/sdk');
    expect(cleanEnvPath('/opt/sdk')).toBe('/opt/sdk');
  });
  it('空的或只有引號時是 undefined', () => {
    expect(cleanEnvPath(undefined)).toBeUndefined();
    expect(cleanEnvPath('')).toBeUndefined();
    expect(cleanEnvPath('""')).toBeUndefined();
  });
});

describe('localPropertiesContent', () => {
  it('照 Java properties 的規則跳脫反斜線與冒號', () => {
    expect(localPropertiesContent('C:\\Users\\me\\Sdk')).toBe('sdk.dir=C\\:\\\\Users\\\\me\\\\Sdk\n');
    expect(localPropertiesContent('/opt/sdk')).toBe('sdk.dir=/opt/sdk\n');
  });
});

describe('findSdkDir / findJavaHome', () => {
  it('ANDROID_HOME 帶引號也能用', () => {
    expect(findSdkDir({ ANDROID_HOME: '"/sdk"' }, (p) => p === '/sdk')).toBe('/sdk');
  });
  it('ANDROID_HOME 指到不存在的地方時，改找預設位置', () => {
    const fallback = path.join('/local', 'Android', 'Sdk');
    expect(findSdkDir({ ANDROID_HOME: '/nope', LOCALAPPDATA: '/local' }, (p) => p === fallback)).toBe(fallback);
  });
  it('有 JAVA_HOME 就用它，沒有才找 Android Studio 的 JBR', () => {
    expect(findJavaHome({ JAVA_HOME: '"/jdk21"' }, () => false)).toBe('/jdk21');
    const jbr = path.join('/pf', 'Android', 'Android Studio', 'jbr');
    expect(findJavaHome({ ProgramFiles: '/pf' }, (p) => p === jbr)).toBe(jbr);
    expect(findJavaHome({}, () => false)).toBeUndefined();
  });
});

describe('envValue', () => {
  it('不分大小寫', () => {
    expect(envValue({ PROGRAMFILES: '/pf' }, 'ProgramFiles')).toBe('/pf');
    expect(envValue({}, 'ProgramFiles')).toBeUndefined();
  });
  it('findJavaHome 也認得大寫的 PROGRAMFILES', () => {
    const jbr = path.join('/pf', 'Android', 'Android Studio', 'jbr');
    expect(findJavaHome({ PROGRAMFILES: '/pf' }, (p) => p === jbr)).toBe(jbr);
  });
});
