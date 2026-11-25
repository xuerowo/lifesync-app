// 比對兩個資料夾裡同名的截圖，一個像素一個像素比（階段 3 的驗證工具，第 3 階段計畫 7.1）。
// 用 Electron 內建的 nativeImage 讀寫 PNG，不需要另外裝套件。
//
// 用法（在專案資料夾執行）：
//   npx electron scripts/ui-diff.cjs <改之前的資料夾> <改之後的資料夾> [--out <差異圖資料夾>]
// 每張圖印出有幾個像素不同；有不同的圖會在差異圖資料夾（預設是「改之後的資料夾\diff」）
// 存一張差異圖：不同的像素塗紅色，其他部分變淡。
// 全部一樣時結束代碼是 0；有任何不同、缺圖或尺寸不同時是 1。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, nativeImage } = require('electron');

// 這支程式自己的設定、快取放到系統暫存資料夾，不碰任何 LifeSync 的資料夾
app.setName('lifesync-ui-diff');
app.setPath('userData', path.join(os.tmpdir(), 'lifesync-ui-diff-userdata'));
app.disableHardwareAcceleration();

function parseArgs(argv) {
  const dirs = [];
  let out = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out = argv[++i];
    else dirs.push(argv[i]);
  }
  if (dirs.length !== 2) return null;
  const after = path.resolve(dirs[1]);
  return { before: path.resolve(dirs[0]), after, out: path.resolve(out || path.join(after, 'diff')) };
}

function readBitmap(file) {
  const img = nativeImage.createFromPath(file);
  if (img.isEmpty()) return null;
  // toBitmap 是 BGRA，每個像素 4 個位元組
  return { size: img.getSize(), bitmap: img.toBitmap() };
}

/** 比對兩張圖；回傳不同的像素數和差異圖（沒有不同時差異圖是 null） */
function diffImages(a, b) {
  const { width, height } = a.size;
  const count = width * height;
  const out = Buffer.alloc(count * 4);
  let changed = 0;
  for (let p = 0; p < count * 4; p += 4) {
    const same = a.bitmap[p] === b.bitmap[p] && a.bitmap[p + 1] === b.bitmap[p + 1]
      && a.bitmap[p + 2] === b.bitmap[p + 2] && a.bitmap[p + 3] === b.bitmap[p + 3];
    if (same) {
      // 沒變的地方：原圖變淡（和白色各半）
      out[p] = (b.bitmap[p] + 255) >> 1;
      out[p + 1] = (b.bitmap[p + 1] + 255) >> 1;
      out[p + 2] = (b.bitmap[p + 2] + 255) >> 1;
      out[p + 3] = 255;
    } else {
      changed++;
      out[p] = 0; out[p + 1] = 0; out[p + 2] = 255; out[p + 3] = 255; // BGRA 的紅色
    }
  }
  return { changed, image: changed ? nativeImage.createFromBitmap(out, { width, height }) : null };
}

function run(opts) {
  const list = (dir) => fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.png')).sort();
  const beforeFiles = list(opts.before);
  const afterFiles = new Set(list(opts.after));
  let bad = 0;
  let totalChanged = 0;
  for (const name of beforeFiles) {
    if (!afterFiles.has(name)) {
      console.log(`✗ ${name}：改之後的資料夾裡沒有這張`);
      bad++;
      continue;
    }
    afterFiles.delete(name);
    const a = readBitmap(path.join(opts.before, name));
    const b = readBitmap(path.join(opts.after, name));
    if (!a || !b) {
      console.log(`✗ ${name}：讀不到圖`);
      bad++;
      continue;
    }
    if (a.size.width !== b.size.width || a.size.height !== b.size.height) {
      console.log(`✗ ${name}：尺寸不同（${a.size.width}×${a.size.height} → ${b.size.width}×${b.size.height}）`);
      bad++;
      continue;
    }
    const { changed, image } = diffImages(a, b);
    totalChanged += changed;
    if (changed) {
      fs.mkdirSync(opts.out, { recursive: true });
      const diffFile = path.join(opts.out, name);
      fs.writeFileSync(diffFile, image.toPNG());
      console.log(`✗ ${name}：${changed} 個像素不同（差異圖：${diffFile}）`);
      bad++;
    } else {
      console.log(`✓ ${name}：0 個像素不同`);
    }
  }
  for (const name of afterFiles) {
    console.log(`✗ ${name}：改之前的資料夾裡沒有這張`);
    bad++;
  }
  console.log(`\n共比對 ${beforeFiles.length} 張，${bad} 張有問題，不同的像素合計 ${totalChanged} 個`);
  return bad === 0 ? 0 : 1;
}

const opts = parseArgs(process.argv.slice(2).filter((a) => !a.startsWith('--inspect') && a !== '.'));
app.whenReady().then(() => {
  let code = 1;
  if (!opts) {
    console.log('用法：npx electron scripts/ui-diff.cjs <改之前的資料夾> <改之後的資料夾> [--out <差異圖資料夾>]');
  } else {
    try {
      code = run(opts);
    } catch (e) {
      console.error(`[ui-diff] ${e && e.stack ? e.stack : e}`);
    }
  }
  app.exit(code);
});
