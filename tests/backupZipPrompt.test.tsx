// 手機匯出完整備份前缺圖片時的詢問（D18）和進行中的狀態列（src/components/Settings/BackupZipActions.tsx，手機版第 5 階段 WP11）。
// 畫面固定在 tests/__snapshots__/backup-zip-prompt.html。內容都是編的測試資料。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BackupStepStatus, MissingImagesPrompt } from '../src/components/Settings/BackupZipActions.tsx';
import type { MissingImagesPromptProps } from '../src/components/Settings/BackupZipActions.tsx';

const MB = 1024 * 1024;

const prompt = (props: Partial<MissingImagesPromptProps>) =>
  renderToStaticMarkup(
    <MissingImagesPrompt missing={3} downloadable={3} downloadableBytes={12 * MB} afterDownload={false} onChoose={() => {}} {...props} />,
  );

describe('缺圖片時的詢問', () => {
  it('雲端都有：可以先下載（只在 Wi-Fi）或照樣匯出', () => {
    const html = prompt({});
    expect(html).toContain('有 3 張這支手機還沒有');
    expect(html).toContain('先下載缺的 3 張（約 12\u00a0MB，只在 Wi-Fi）');
    expect(html).toContain('照樣匯出（備份裡少 3 張）');
    expect(html).toContain('取消，不匯出');
  });

  it('雲端也沒有：不給「先下載」', () => {
    const html = prompt({ downloadable: 0, downloadableBytes: 0 });
    expect(html).not.toContain('先下載缺的');
    expect(html).toContain('現在沒辦法先下載');
    expect(html).toContain('照樣匯出（備份裡少 3 張）');
  });

  it('下載過還是有缺：改問要不要照樣匯出', () => {
    const html = prompt({ missing: 1, downloadable: 0, downloadableBytes: 0, afterDownload: true });
    expect(html).toContain('還是有圖片這支手機沒有');
    expect(html).toContain('照樣匯出（備份裡少 1 張）');
  });

  it('畫面', async () => {
    const parts = [
      prompt({}),
      prompt({ missing: 5, downloadable: 2, downloadableBytes: 3 * MB }),
      prompt({ downloadable: 0, downloadableBytes: 0 }),
      prompt({ missing: 1, downloadable: 0, downloadableBytes: 0, afterDownload: true }),
      renderToStaticMarkup(<BackupStepStatus step="open" detail="已經檢查 4 / 10 張圖片（1.2 MB / 3.0 MB）" onCancel={() => {}} />),
      renderToStaticMarkup(<BackupStepStatus step="sync" detail={null} onCancel={() => {}} />),
    ];
    await expect(parts.join('\n\n')).toMatchFileSnapshot('./__snapshots__/backup-zip-prompt.html');
  });
});

describe('進行中的狀態列', () => {
  it('可以取消的步驟才有「取消」', () => {
    expect(renderToStaticMarkup(<BackupStepStatus step="gallery" detail={null} onCancel={() => {}} />)).toContain('取消');
    const sync = renderToStaticMarkup(<BackupStepStatus step="sync" detail={null} onCancel={() => {}} />);
    expect(sync).toContain('正在先和雲端同步');
    expect(sync).not.toContain('</svg> 取消');
    expect(renderToStaticMarkup(<BackupStepStatus step="data" detail={null} onCancel={() => {}} />)).not.toContain('<button');
  });
});
