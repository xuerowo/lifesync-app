// 比對兩個資料夾裡同名的截圖，一個像素一個像素比（階段 3 的驗證工具，第 3 階段計畫 7.1）。
// 用 Electron 內建的 nativeImage 讀寫 PNG，不需要另外裝套件。
//
// 用法（在專案資料夾執行）：
//   npx electron scripts/ui-diff.cjs <改之前的資料夾> <改之後的資料夾> [--out <差異圖資料夾>] [--tolerance <0-255>]
// 每張圖印出有幾個像素不同、顏色最多差多少；有不同的圖會在差異圖資料夾（預設是「改之後的資料夾\diff」）
// 存一張差異圖：超過容許值的像素塗紅色，容許範圍內的細微差異塗黃色，其他部分變淡。
// --tolerance：每個顏色通道差多少以內（含）不算「改到」，預設 0（一點都不能差）。
//   同一份程式截兩次，有大片陰影、毛玻璃（backdrop-blur）的畫面，GPU 每次畫出來會差 1～2（滿分 255），
//   肉眼完全看不出來；確認「改之前／改之後完全一樣」時用 --tolerance 2，真的改到畫面的差異都遠大於這個值。
// 全部一樣（或都在容許範圍內）時結束代碼是 0；有超過容許值的不同、缺圖或尺寸不同時是 1。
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
  let tolerance = 0;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out = argv[++i];
    else if (argv[i] === '--tolerance') tolerance = Number(argv[++i]);
    else dirs.push(argv[i]);
  }
  if (dirs.length !== 2 || !Number.isInteger(tolerance) || tolerance < 0 || tolerance > 255) return null;
  const after = path.resolve(dirs[1]);
  return { before: path.resolve(dirs[0]), after, out: path.resolve(out || path.join(after, 'diff')), tolerance };
}

function readBitmap(file) {
  const img = nativeImage.createFromPath(file);
  if (img.isEmpty()) return null;
  // toBitmap 是 BGRA，每個像素 4 個位元組
  return { size: img.getSize(), bitmap: img.toBitmap() };
}

/**
 * 比對兩張圖。回傳：changed＝超過容許值的像素數、subtle＝有差但在容許範圍內的像素數、
 * maxDelta＝所有像素裡顏色通道最多差多少、差異圖（完全一樣時是 null）
 */
function diffImages(a, b, tolerance) {
  const { width, height } = a.size;
  const count = width * height;
  const out = Buffer.alloc(count * 4);
  let changed = 0;
  let subtle = 0;
  let maxDelta = 0;
  for (let p = 0; p < count * 4; p += 4) {
    let delta = 0;
    for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(a.bitmap[p + c] - b.bitmap[p + c]));
    if (delta > maxDelta) maxDelta = delta;
    if (delta === 0) {
      // 沒變的地方：原圖變淡（和白色各半）
      out[p] = (b.bitmap[p] + 255) >> 1;
      out[p + 1] = (b.bitmap[p + 1] + 255) >> 1;
      out[p + 2] = (b.bitmap[p + 2] + 255) >> 1;
      out[p + 3] = 255;
    } else if (delta <= tolerance) {
      subtle++;
      out[p] = 0; out[p + 1] = 200; out[p + 2] = 255; out[p + 3] = 255; // BGRA 的黃色
    } else {
      changed++;
      out[p] = 0; out[p + 1] = 0; out[p + 2] = 255; out[p + 3] = 255; // BGRA 的紅色
    }
  }
  const image = changed || subtle ? nativeImage.createFromBitmap(out, { width, height }) : null;
  return { changed, subtle, maxDelta, image };
}

function run(opts) {
  const list = (dir) => fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.png')).sort();
  const beforeFiles = list(opts.before);
  const afterFiles = new Set(list(opts.after));
  let bad = 0;
  let totalChanged = 0;
  let totalSubtle = 0;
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
    const { changed, subtle, maxDelta, image } = diffImages(a, b, opts.tolerance);
    totalChanged += changed;
    totalSubtle += subtle;
    let diffFile = '';
    if (image) {
      fs.mkdirSync(opts.out, { recursive: true });
      diffFile = path.join(opts.out, name);
      fs.writeFileSync(diffFile, image.toPNG());
    }
    if (changed) {
      console.log(`✗ ${name}：${changed} 個像素不同，顏色最多差 ${maxDelta}／255（差異圖：${diffFile}）`);
      bad++;
    } else if (subtle) {
      console.log(`✓ ${name}：0 個像素超過容許值（另有 ${subtle} 個像素差 ${maxDelta}／255 以內；差異圖：${diffFile}）`);
    } else {
      console.log(`✓ ${name}：0 個像素不同`);
    }
  }
  for (const name of afterFiles) {
    console.log(`✗ ${name}：改之前的資料夾裡沒有這張`);
    bad++;
  }
  const subtleNote = opts.tolerance ? `；容許每個顏色差 ${opts.tolerance} 以內，這種細微差異合計 ${totalSubtle} 個像素` : '';
  console.log(`\n共比對 ${beforeFiles.length} 張，${bad} 張有問題，超過容許值的像素合計 ${totalChanged} 個${subtleNote}`);
  return bad === 0 ? 0 : 1;
}

const opts = parseArgs(process.argv.slice(2).filter((a) => !a.startsWith('--inspect') && a !== '.'));
app.whenReady().then(() => {
  let code = 1;
  if (!opts) {
    console.log('用法：npx electron scripts/ui-diff.cjs <改之前的資料夾> <改之後的資料夾> [--out <差異圖資料夾>] [--tolerance <0-255>]');
  } else {
    try {
      code = run(opts);
    } catch (e) {
      console.error(`[ui-diff] ${e && e.stack ? e.stack : e}`);
    }
  }
  app.exit(code);
});
