// src/shared/newSyncSetting.ts 抄了一份探測結果的型別（主程序不能 import 畫面的檔案），這裡檢查兩邊一樣
import { describe, expectTypeOf, it } from 'vitest';
import type { DavSupport, ProbeResult } from '../src/sync/engine.ts';
import type { GalleryProbeResult } from '../src/platform/legacyGalleryCopy.ts';
import type { ActivationGalleryProbeResult, ActivationProbeResult, ActivationSupport } from '../src/shared/newSyncSetting.ts';

describe('啟用紀錄的探測型別和原本的一樣', () => {
  it('ProbeResult、DavSupport、GalleryProbeResult', () => {
    expectTypeOf<ActivationProbeResult>().toEqualTypeOf<ProbeResult>();
    expectTypeOf<ActivationSupport>().toEqualTypeOf<DavSupport>();
    expectTypeOf<ActivationGalleryProbeResult>().toEqualTypeOf<GalleryProbeResult>();
  });
});
