// 手機版的圖示和開啟畫面（第 6 階段計畫 WP5、S11）：檔案由 scripts/make-android-icons.ps1 產生。
// 這裡確認檔案都在、像素大小對、設定檔互相指到對的資源，前景圖案留在安全範圍內，
// 以及測試版的圖示背景色是琥珀色，和正式版分得出來。實際好不好看要在模擬器或手機上看。
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { describe, expect, it } from 'vitest';

const projectRoot = path.resolve(import.meta.dirname, '..');
const mainRes = path.join(projectRoot, 'android', 'app', 'src', 'main', 'res');
const devRes = path.join(projectRoot, 'android', 'app', 'src', 'dev', 'res');

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 } as const;

interface Png {
  width: number;
  height: number;
  colorType: number;
  bitDepth: number;
  /** 每個像素 4 個位元組（RGBA），只在 8 位元 RGBA 時有 */
  rgba?: Buffer;
}

/** 讀 PNG：IHDR 的寬高，8 位元 RGBA（色彩類型 6）的話再解出像素 */
function readPng(file: string): Png {
  const data = fs.readFileSync(file);
  expect(data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
  expect(data.toString('latin1', 12, 16)).toBe('IHDR');
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  const bitDepth = data[24];
  const colorType = data[25];
  const interlace = data[28];
  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) return { width, height, colorType, bitDepth };

  const idat: Buffer[] = [];
  for (let pos = 8; pos < data.length; ) {
    const length = data.readUInt32BE(pos);
    const type = data.toString('latin1', pos + 4, pos + 8);
    if (type === 'IDAT') idat.push(data.subarray(pos + 8, pos + 8 + length));
    pos += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x];
      const a = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const b = y > 0 ? rgba[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? rgba[(y - 1) * stride + x - 4] : 0;
      let predicted = 0;
      if (filter === 1) predicted = a;
      else if (filter === 2) predicted = b;
      else if (filter === 3) predicted = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        predicted = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      rgba[y * stride + x] = (value + predicted) & 0xff;
    }
  }
  return { width, height, colorType, bitDepth, rgba };
}

const alphaAt = (png: Png, x: number, y: number) => png.rgba![(y * png.width + x) * 4 + 3];

/** 離中心超過 radius 像素的點裡，最大的不透明度 */
function maxAlphaOutside(png: Png, radius: number): number {
  let max = 0;
  const c = png.width / 2;
  for (let y = 0; y < png.height; y++)
    for (let x = 0; x < png.width; x++)
      if (Math.hypot(x + 0.5 - c, y + 0.5 - c) > radius) max = Math.max(max, alphaAt(png, x, y));
  return max;
}

const read = (file: string) => fs.readFileSync(file, 'utf8');
const backgroundColor = (res: string) =>
  /<color name="ic_launcher_background">(#[0-9A-Fa-f]{6})<\/color>/.exec(read(path.join(res, 'values', 'ic_launcher_background.xml')))?.[1];

describe('自適應圖示（Android 8 以上）', () => {
  it.each(['ic_launcher', 'ic_launcher_round'])('mipmap-anydpi-v26/%s.xml 的前景、背景指到對的資源，沒有單色圖示', (name) => {
    const xml = read(path.join(mainRes, 'mipmap-anydpi-v26', `${name}.xml`));
    expect(xml).toContain('<background android:drawable="@color/ic_launcher_background"/>');
    expect(xml).toContain('<foreground android:drawable="@mipmap/ic_launcher_foreground"/>');
    expect(xml).not.toContain('<monochrome');
  });

  it.each(Object.entries(DENSITIES))('mipmap-%s 的前景是 108dp、圖案留在 66dp 安全範圍內', (density, scale) => {
    const png = readPng(path.join(mainRes, `mipmap-${density}`, 'ic_launcher_foreground.png'));
    expect(png.width).toBe(108 * scale);
    expect(png.height).toBe(108 * scale);
    expect(png.colorType).toBe(6);
    const c = png.width / 2;
    // 中間（圖案）不透明、四個角落（給背景色）全透明
    expect(alphaAt(png, Math.floor(c), Math.floor(c))).toBe(255);
    expect(alphaAt(png, 0, 0)).toBe(0);
    expect(alphaAt(png, png.width - 1, png.height - 1)).toBe(0);
    // 淡出到 36.3dp 為止：圓形遮罩（36dp）外面什麼都沒有，各種形狀的桌面都只會露出背景色
    expect(maxAlphaOutside(png, 36.5 * scale)).toBe(0);
  });

  it('正式版的背景色是淡色（和白色圖塊一樣），測試版是琥珀色 #FFE7B3（S11）', () => {
    const prod = backgroundColor(mainRes);
    expect(prod).toBeDefined();
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(prod!.slice(i, i + 2), 16));
    expect(Math.min(r, g, b)).toBeGreaterThanOrEqual(0xe0);
    expect(backgroundColor(devRes)?.toUpperCase()).toBe('#FFE7B3');
  });

  it('測試版只換背景色，不另外放前景或自適應圖示設定（圖案和正式版相同）', () => {
    for (const density of Object.keys(DENSITIES)) {
      expect(fs.existsSync(path.join(devRes, `mipmap-${density}`, 'ic_launcher_foreground.png'))).toBe(false);
    }
    expect(fs.existsSync(path.join(devRes, 'mipmap-anydpi-v26'))).toBe(false);
  });
});

describe('舊式圖示（Android 7）', () => {
  it.each(
    [mainRes, devRes].flatMap((res) =>
      Object.entries(DENSITIES).flatMap(([density, scale]) =>
        ['ic_launcher', 'ic_launcher_round'].map((name) => ({ file: path.join(res, `mipmap-${density}`, `${name}.png`), scale })),
      ),
    ),
  )('$file 是 48dp、角落透明', ({ file, scale }) => {
    const png = readPng(file);
    expect(png.width).toBe(48 * scale);
    expect(png.height).toBe(48 * scale);
    expect(alphaAt(png, 0, 0)).toBe(0);
    expect(alphaAt(png, png.width / 2, png.height / 2)).toBe(255);
  });

  it('測試版的舊式圖示和正式版不一樣（琥珀色底）', () => {
    const prod = fs.readFileSync(path.join(mainRes, 'mipmap-xxhdpi', 'ic_launcher.png'));
    const dev = fs.readFileSync(path.join(devRes, 'mipmap-xxhdpi', 'ic_launcher.png'));
    expect(dev.equals(prod)).toBe(false);
  });
});

describe('開啟畫面', () => {
  it.each(Object.entries(DENSITIES))('drawable-%s/splash_icon.png 是 288dp、圖案在系統顯示的 192dp 圓內', (density, scale) => {
    const png = readPng(path.join(mainRes, `drawable-${density}`, 'splash_icon.png'));
    expect(png.width).toBe(288 * scale);
    expect(png.height).toBe(288 * scale);
    expect(alphaAt(png, png.width / 2, png.height / 2)).toBe(255);
    expect(maxAlphaOutside(png, 96 * scale)).toBe(0);
  });

  it('啟動主題用 Android 12 的開啟畫面設定：底色同圖示背景、中間是 splash_icon、結束後換回 App 主題', () => {
    const styles = read(path.join(mainRes, 'values', 'styles.xml'));
    const launch = /<style name="AppTheme\.NoActionBarLaunch" parent="Theme\.SplashScreen">([\s\S]*?)<\/style>/.exec(styles)?.[1];
    expect(launch).toBeDefined();
    expect(launch).toContain('<item name="windowSplashScreenBackground">@color/ic_launcher_background</item>');
    expect(launch).toContain('<item name="windowSplashScreenAnimatedIcon">@drawable/splash_icon</item>');
    expect(launch).toContain('<item name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>');
    // Capacitor 預設的整張 splash.png 已不用（android:background 會套到每個畫面元件上）
    expect(launch).not.toContain('@drawable/splash<');
    expect(styles).not.toContain('android:background">@drawable/splash');
  });

  it('沒有深色版的圖示或開啟畫面（App 只有淺色畫面）', () => {
    const resDirs = fs.readdirSync(mainRes);
    expect(resDirs.filter((d) => /night/.test(d))).toEqual([]);
  });
});
