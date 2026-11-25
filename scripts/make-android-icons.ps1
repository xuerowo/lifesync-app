<#
.SYNOPSIS
  從 public/app-icon.png（電腦版的圖示）產生手機版（Android）的桌面圖示和開啟畫面圖示。

.DESCRIPTION
  只用 PowerShell 和 Windows 內建的 System.Drawing，不用另外安裝東西。
  同一張原圖、同樣的程式，每次跑出來的檔案都一樣，可以放心重跑；產生的 PNG 直接提交到 Git。

  產生的檔案（android/app/src/ 底下）：
  - main/res/mipmap-*/ic_launcher_foreground.png
      Android 8 以上的「自適應圖示」前景層：108dp 見方，圖案圓的直徑約 60%（64.8dp），
      在 66dp 的安全範圍內，各家桌面不管裁成圓形、方形、圓角方形都不會切到圖案。
  - main/res/values/ic_launcher_background.xml、dev/res/values/ic_launcher_background.xml
      自適應圖示的背景色。正式版取原圖白色圖塊本身的顏色（見下面算 $prodBackground 的說明），
      測試版用琥珀色 #FFE7B3（第 6 階段計畫 S11），兩個 App 在桌面上一眼分得出來。
  - main/res/mipmap-*/ic_launcher.png、ic_launcher_round.png（正式版）
    dev/res/mipmap-*/ic_launcher.png、ic_launcher_round.png（測試版，琥珀色底）
      給 Android 7 的舊式圖示（48dp）。Android 8 以上用 mipmap-anydpi-v26 的自適應圖示，不看這些。
  - main/res/drawable-*/splash_icon.png
      開啟 App 時的畫面中間那個圖示（Android 12 起的系統開啟畫面；舊版由 androidx 的 core-splashscreen 畫）。
      288dp 見方，系統只顯示中間直徑 192dp 的圓，圖案和淡出的邊都在這個圓內。

  用法（在專案根目錄）：
    powershell -ExecutionPolicy Bypass -File scripts\make-android-icons.ps1
    powershell -ExecutionPolicy Bypass -File scripts\make-android-icons.ps1 -Preview <資料夾>
  -Preview：另外把預覽圖存到指定資料夾（不放進專案）：各種桌面遮罩（圓形、方圓、圓角方形）下的樣子、
  完整 108dp 畫布加上安全範圍的參考線、開啟畫面，正式版和測試版各一份，還有一張全部排在一起的總覽。
#>
[CmdletBinding()]
param(
    [string]$Preview
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$root = Split-Path -Parent $PSScriptRoot
$sourcePath = Join-Path $root 'public\app-icon.png'
$mainRes = Join-Path $root 'android\app\src\main\res'
$devRes = Join-Path $root 'android\app\src\dev\res'

# 測試版的圖示背景色（第 6 階段計畫 S11）
$devBackground = '#FFE7B3'

# 各種螢幕密度對 dp 的倍數（mdpi = 1 倍）
$densities = [ordered]@{ mdpi = 1.0; hdpi = 1.5; xhdpi = 2.0; xxhdpi = 3.0; xxxhdpi = 4.0 }

# 圖案圓的大小（直徑占 108dp 畫布的比例）。60% = 64.8dp，比 66dp 的安全範圍小一點
$artShare = 0.60
# 圖案外圍的淡出：從圖案圓的邊（1.00 倍半徑）開始變透明，到 1.12 倍半徑完全透明。
# 這段範圍裡是原圖的白色圖塊和圖案的柔光，淡出後和背景色接起來，看不出接縫。
# 1.12 倍半徑 = 36.3dp，剛好超過圓形遮罩的 36dp：圓形桌面上邊緣幾乎全是背景色，測試版的琥珀色看得出來。
$fadeStart = 1.00
$fadeEnd = 1.12

$csharp = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class LifeSyncIcons
{
    // 讀進來並轉成 32 位元 ARGB，之後讀像素比較單純
    public static Bitmap Load(string path)
    {
        using (Bitmap raw = new Bitmap(path))
        {
            return raw.Clone(new Rectangle(0, 0, raw.Width, raw.Height), PixelFormat.Format32bppArgb);
        }
    }

    static byte[] ReadPixels(Bitmap b)
    {
        BitmapData data = b.LockBits(new Rectangle(0, 0, b.Width, b.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        byte[] px = new byte[b.Width * b.Height * 4];
        for (int y = 0; y < b.Height; y++)
            Marshal.Copy(IntPtr.Add(data.Scan0, y * data.Stride), px, y * b.Width * 4, b.Width * 4);
        b.UnlockBits(data);
        return px;
    }

    static void WritePixels(Bitmap b, byte[] px)
    {
        BitmapData data = b.LockBits(new Rectangle(0, 0, b.Width, b.Height), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        for (int y = 0; y < b.Height; y++)
            Marshal.Copy(px, y * b.Width * 4, IntPtr.Add(data.Scan0, y * data.Stride), b.Width * 4);
        b.UnlockBits(data);
    }

    // 量出圖案圓的位置和大小：回傳 { 中心 x, 中心 y, 圖案半徑, 白色圖塊半寬 }（原圖像素）。
    // 中心 = 不透明部分（白色圖塊）的正中央；
    // 半徑 = 從中心往 360 個方向，找最外面一個「明顯有顏色」的點（RGB 最大減最小 > 40），取中位數。
    // 用中位數是因為右下方有一圈彩色柔光比圖案圓大，只會影響少數方向。
    public static double[] Measure(Bitmap src)
    {
        int w = src.Width, h = src.Height;
        byte[] px = ReadPixels(src);
        int minX = w, minY = h, maxX = -1, maxY = -1;
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
                if (px[(y * w + x) * 4 + 3] >= 128)
                {
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
        if (maxX < 0) throw new Exception("原圖是全透明的");
        double cx = (minX + maxX + 1) / 2.0, cy = (minY + maxY + 1) / 2.0;
        double half = Math.Min(maxX - minX + 1, maxY - minY + 1) / 2.0;
        List<double> radii = new List<double>();
        for (int k = 0; k < 360; k++)
        {
            double a = k * Math.PI / 180;
            double last = 0;
            for (double r = half * 0.3; r < half; r += 1)
            {
                int x = (int)Math.Floor(cx + r * Math.Cos(a)), y = (int)Math.Floor(cy + r * Math.Sin(a));
                if (x < 0 || y < 0 || x >= w || y >= h) break;
                int i = (y * w + x) * 4;
                if (px[i + 3] < 255) break;
                int mx = Math.Max(px[i], Math.Max(px[i + 1], px[i + 2]));
                int mn = Math.Min(px[i], Math.Min(px[i + 1], px[i + 2]));
                if (mx - mn > 40) last = r;
            }
            radii.Add(last);
        }
        radii.Sort();
        double median = (radii[179] + radii[180]) / 2;
        return new double[] { cx, cy, median, half };
    }

    // 白色圖塊的平均顏色：在圖案圓外 d0～d1 倍半徑的環上，只算不透明、顏色很淡（RGB 最大減最小 <= satMax）的點，
    // 也就是避開彩色柔光，只取圖塊本身的底色。回傳 { R, G, B, 用到的點數 }。
    public static double[] TileColor(Bitmap src, double cx, double cy, double artR, double d0, double d1, int satMax)
    {
        int w = src.Width, h = src.Height;
        byte[] px = ReadPixels(src);
        double sr = 0, sg = 0, sb = 0; long n = 0;
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
            {
                double d = Math.Sqrt((x + 0.5 - cx) * (x + 0.5 - cx) + (y + 0.5 - cy) * (y + 0.5 - cy)) / artR;
                if (d < d0 || d > d1) continue;
                int i = (y * w + x) * 4;
                if (px[i + 3] < 255) continue;
                int mx = Math.Max(px[i], Math.Max(px[i + 1], px[i + 2]));
                int mn = Math.Min(px[i], Math.Min(px[i + 1], px[i + 2]));
                if (mx - mn > satMax) continue;
                sb += px[i]; sg += px[i + 1]; sr += px[i + 2]; n++;
            }
        if (n == 0) throw new Exception("找不到圖塊的底色");
        return new double[] { sr / n, sg / n, sb / n, n };
    }

    // 把原圖的圖案圓畫到 size×size 的透明畫布正中央，圖案半徑變成 outArtR 像素，
    // 再依「離中心幾倍圖案半徑」乘上淡出：fadeStart 以內不透明，到 fadeEnd 平滑地變成全透明。
    // 只取原圖 fadeEnd 倍半徑（再多一點）以內的部分，不會碰到白色圖塊外面的透明圓角。
    public static Bitmap Render(Bitmap src, double cx, double cy, double artR, int size, double outArtR, double fadeStart, double fadeEnd)
    {
        double scale = outArtR / artR;
        double srcHalf = artR * fadeEnd + 3 / scale + 2;
        Bitmap dst = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(dst))
        using (ImageAttributes attr = new ImageAttributes())
        {
            g.Clear(Color.Transparent);
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.SmoothingMode = SmoothingMode.HighQuality;
            attr.SetWrapMode(WrapMode.TileFlipXY);
            float dHalf = (float)(srcHalf * scale);
            RectangleF dest = new RectangleF((float)(size / 2.0 - dHalf), (float)(size / 2.0 - dHalf), 2 * dHalf, 2 * dHalf);
            PointF[] pts = new PointF[] { dest.Location, new PointF(dest.Right, dest.Top), new PointF(dest.Left, dest.Bottom) };
            g.DrawImage(src, pts, new RectangleF((float)(cx - srcHalf), (float)(cy - srcHalf), (float)(2 * srcHalf), (float)(2 * srcHalf)), GraphicsUnit.Pixel, attr);
        }
        byte[] px = ReadPixels(dst);
        double c = size / 2.0;
        for (int y = 0; y < size; y++)
            for (int x = 0; x < size; x++)
            {
                double d = Math.Sqrt((x + 0.5 - c) * (x + 0.5 - c) + (y + 0.5 - c) * (y + 0.5 - c)) / outArtR;
                double keep;
                if (d <= fadeStart) keep = 1;
                else if (d >= fadeEnd) keep = 0;
                else
                {
                    double t = (d - fadeStart) / (fadeEnd - fadeStart);
                    keep = 1 - t * t * (3 - 2 * t);
                }
                int i = (y * size + x) * 4;
                px[i + 3] = (byte)Math.Round(px[i + 3] * keep);
                if (px[i + 3] == 0) { px[i] = 0; px[i + 1] = 0; px[i + 2] = 0; }
            }
        WritePixels(dst, px);
        return dst;
    }

    // 遮罩形狀（x、y 是左上角，w 是邊長）：circle 圓形、squircle 方圓（超橢圓 n=4）、
    // rounded 圓角方形（圓角 = 邊長的 radius 倍）、square 正方形
    public static GraphicsPath Shape(string shape, float x, float y, float w, float radius)
    {
        GraphicsPath p = new GraphicsPath();
        if (shape == "circle") p.AddEllipse(x, y, w, w);
        else if (shape == "square") p.AddRectangle(new RectangleF(x, y, w, w));
        else if (shape == "rounded")
        {
            float d = 2 * w * radius;
            p.AddArc(x, y, d, d, 180, 90);
            p.AddArc(x + w - d, y, d, d, 270, 90);
            p.AddArc(x + w - d, y + w - d, d, d, 0, 90);
            p.AddArc(x, y + w - d, d, d, 90, 90);
            p.CloseFigure();
        }
        else if (shape == "squircle")
        {
            PointF[] pts = new PointF[720];
            float h = w / 2;
            for (int k = 0; k < 720; k++)
            {
                double t = k * Math.PI / 360;
                double ct = Math.Cos(t), st = Math.Sin(t);
                pts[k] = new PointF(
                    (float)(x + h + h * Math.Sign(ct) * Math.Pow(Math.Abs(ct), 0.5)),
                    (float)(y + h + h * Math.Sign(st) * Math.Pow(Math.Abs(st), 0.5)));
            }
            p.AddPolygon(pts);
        }
        else throw new Exception("不認得的形狀：" + shape);
        return p;
    }

    // 在 outW×outH 的畫布上：先鋪 page 顏色（可以是透明），再把「背景色 + 前景（放在 fgX、fgY）」
    // 依 path 的形狀貼上去（邊緣反鋸齒）。
    public static Bitmap Compose(int outW, int outH, Color page, Color background, Bitmap fg, float fgX, float fgY, GraphicsPath path)
    {
        Bitmap layer = new Bitmap(outW, outH, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(layer))
        {
            g.Clear(background);
            g.CompositingMode = CompositingMode.SourceOver;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.InterpolationMode = InterpolationMode.NearestNeighbor;
            g.DrawImage(fg, new RectangleF(fgX, fgY, fg.Width, fg.Height), new RectangleF(0, 0, fg.Width, fg.Height), GraphicsUnit.Pixel);
        }
        Bitmap output = new Bitmap(outW, outH, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(output))
        using (TextureBrush brush = new TextureBrush(layer))
        {
            g.Clear(page);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.FillPath(brush, path);
        }
        layer.Dispose();
        return output;
    }
}
'@

if (-not ('LifeSyncIcons' -as [type])) {
    Add-Type -AssemblyName System.Drawing
    if ($PSVersionTable.PSEdition -eq 'Core') {
        # PowerShell 7：System.Drawing 拆成好幾個組件，把已載入的那些（含 GDI+ 的內部組件）都列為參考
        $drawing = [AppDomain]::CurrentDomain.GetAssemblies() |
            Where-Object { $_.GetName().Name -match '^System\.(Drawing|Private\.Windows)' -and $_.Location } |
            ForEach-Object { $_.Location }
        Add-Type -TypeDefinition $csharp -ReferencedAssemblies (@($drawing) + 'System.Runtime.InteropServices', 'System.Collections', 'System.Runtime')
    } else {
        # Windows PowerShell 5.1（Windows 內建的 powershell.exe）
        Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Drawing
    }
}

function ConvertTo-Hex([int]$r, [int]$g, [int]$b) { '#{0:X2}{1:X2}{2:X2}' -f $r, $g, $b }

function Save-Png([System.Drawing.Bitmap]$bitmap, [string]$path) {
    $dir = Split-Path -Parent $path
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
}

function Save-Text([string]$path, [string]$text) {
    $dir = Split-Path -Parent $path
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
    # UTF-8 不加 BOM、換行一律 LF，每次寫出來的位元組都一樣
    [System.IO.File]::WriteAllText($path, $text.Replace("`r`n", "`n"), [System.Text.UTF8Encoding]::new($false))
}

function Get-BackgroundXml([string]$color, [string]$comment) {
    @"
<?xml version="1.0" encoding="utf-8"?>
<!-- 由 scripts/make-android-icons.ps1 產生，不要手改。
     $comment -->
<resources>
    <color name="ic_launcher_background">$color</color>
</resources>
"@
}

$source = [LifeSyncIcons]::Load($sourcePath)
try {
    $m = [LifeSyncIcons]::Measure($source)
    $cx = $m[0]; $cy = $m[1]; $artR = $m[2]; $tileHalf = $m[3]
    Write-Host ("原圖 {0}×{1}，圖案圓中心 ({2:F1}, {3:F1})，半徑 {4:F1} 像素（白色圖塊寬的 {5:P0}）" -f $source.Width, $source.Height, $cx, $cy, $artR, ($artR / $tileHalf))
    if ($artR * $fadeEnd + 8 -gt $tileHalf) { throw '圖案圓太大，淡出範圍會超出白色圖塊，請調整 fadeEnd' }

    # 正式版的背景色 = 圖案圓外 1.05～1.24 倍半徑的環上、白色圖塊本身的平均顏色。
    # 前景淡出的那一圈原本就是這塊白色圖塊，背景色和它一樣，淡出後就接得天衣無縫；
    # 也讓手機上的圖示看起來和電腦版的白色圓角方塊一致。
    $tile = [LifeSyncIcons]::TileColor($source, $cx, $cy, $artR, 1.05, 1.24, 24)
    $prodBackground = ConvertTo-Hex ([Math]::Round($tile[0])) ([Math]::Round($tile[1])) ([Math]::Round($tile[2]))
    Write-Host ("正式版背景色 {0}（取 {1} 個圖塊像素的平均）；測試版背景色 {2}" -f $prodBackground, $tile[3], $devBackground)

    Save-Text (Join-Path $mainRes 'values\ic_launcher_background.xml') (Get-BackgroundXml $prodBackground '正式版的圖示背景色和開啟畫面底色：取原圖白色圖塊本身的顏色，和前景淡出的邊接起來看不出接縫。')
    Save-Text (Join-Path $devRes 'values\ic_launcher_background.xml') (Get-BackgroundXml $devBackground '測試版的圖示背景色和開啟畫面底色：琥珀色（第 6 階段計畫 S11），和正式版一眼分得出來。圖案和正式版相同。')

    $variants = [ordered]@{
        prod = @{ Res = $mainRes; Color = [System.Drawing.ColorTranslator]::FromHtml($prodBackground) }
        dev  = @{ Res = $devRes; Color = [System.Drawing.ColorTranslator]::FromHtml($devBackground) }
    }
    $transparent = [System.Drawing.Color]::Transparent

    foreach ($density in $densities.Keys) {
        $k = $densities[$density]

        # 自適應圖示的前景（兩個版本共用，放在 main）
        $size = [int][Math]::Round(108 * $k)
        $fg = [LifeSyncIcons]::Render($source, $cx, $cy, $artR, $size, 108 * $k * $artShare / 2, $fadeStart, $fadeEnd)
        Save-Png $fg (Join-Path $mainRes "mipmap-$density\ic_launcher_foreground.png")
        $fg.Dispose()

        # Android 7 的舊式圖示：48dp 畫布，圖形 44dp（四周留 2dp），內容就是自適應圖示中間 72dp 的可見範圍
        $legacy = [int][Math]::Round(48 * $k)
        $shapeSize = 44 * $k
        $inset = ($legacy - $shapeSize) / 2
        $legacyFg = [LifeSyncIcons]::Render($source, $cx, $cy, $artR, $legacy, $shapeSize * (108 * $artShare / 2) / 72, $fadeStart, $fadeEnd)
        foreach ($name in $variants.Keys) {
            $v = $variants[$name]
            # 圓角方形的圓角約為邊長的 21%，和電腦版白色圖塊的圓角差不多
            $square = [LifeSyncIcons]::Compose($legacy, $legacy, $transparent, $v.Color, $legacyFg, 0, 0, [LifeSyncIcons]::Shape('rounded', $inset, $inset, $shapeSize, 0.21))
            Save-Png $square (Join-Path $v.Res "mipmap-$density\ic_launcher.png")
            $square.Dispose()
            $round = [LifeSyncIcons]::Compose($legacy, $legacy, $transparent, $v.Color, $legacyFg, 0, 0, [LifeSyncIcons]::Shape('circle', $inset, $inset, $shapeSize, 0))
            Save-Png $round (Join-Path $v.Res "mipmap-$density\ic_launcher_round.png")
            $round.Dispose()
        }
        $legacyFg.Dispose()

        # 開啟畫面的圖示：288dp 畫布，系統只顯示中間直徑 192dp 的圓。
        # 圖案直徑 144dp（可見圓的 75%），淡出到 1.12 倍 = 直徑 161dp，整個在可見圓內，底色就是背景色。
        $splashSize = [int][Math]::Round(288 * $k)
        $splash = [LifeSyncIcons]::Render($source, $cx, $cy, $artR, $splashSize, 72 * $k, $fadeStart, $fadeEnd)
        Save-Png $splash (Join-Path $mainRes "drawable-$density\splash_icon.png")
        $splash.Dispose()
    }
    Write-Host '已產生圖示。'

    if ($Preview) {
        # ---- 預覽（只給人看，不放進專案）----
        New-Item -ItemType Directory -Force $Preview | Out-Null
        $k = 4.0
        $fgPath = Join-Path $mainRes 'mipmap-xxxhdpi\ic_launcher_foreground.png'
        $fg = [LifeSyncIcons]::Load($fgPath)
        $splashFg = [LifeSyncIcons]::Load((Join-Path $mainRes 'drawable-xxxhdpi\splash_icon.png'))
        $canvas = 108 * $k      # 432
        $view = 72 * $k         # 288：桌面實際看得到的範圍
        $offset = ($canvas - $view) / 2
        $masks = [ordered]@{ circle = 0; squircle = 0; rounded = 0.21; square8 = 0.08 }
        $page = [System.Drawing.ColorTranslator]::FromHtml('#5B6B7A')
        $tiles = @{}
        foreach ($name in $variants.Keys) {
            $v = $variants[$name]
            foreach ($mask in $masks.Keys) {
                $shapeName = if ($mask -eq 'square8') { 'rounded' } else { $mask }
                $img = [LifeSyncIcons]::Compose($view, $view, $transparent, $v.Color, $fg, -$offset, -$offset, [LifeSyncIcons]::Shape($shapeName, 0, 0, $view, $masks[$mask]))
                Save-Png $img (Join-Path $Preview "$name-$mask.png")
                $tiles["$name-$mask"] = $img
            }
            # 完整的 108dp 畫布：紅線 = 72dp 看得到的範圍，綠圈 = 66dp 安全範圍
            $full = [LifeSyncIcons]::Compose($canvas, $canvas, $transparent, $v.Color, $fg, 0, 0, [LifeSyncIcons]::Shape('square', 0, 0, $canvas, 0))
            $g = [System.Drawing.Graphics]::FromImage($full)
            $g.SmoothingMode = 'AntiAlias'
            $g.DrawRectangle([System.Drawing.Pen]::new([System.Drawing.Color]::Red, 2), $offset, $offset, $view, $view)
            $g.DrawEllipse([System.Drawing.Pen]::new([System.Drawing.Color]::LimeGreen, 2), $canvas / 2 - 33 * $k, $canvas / 2 - 33 * $k, 66 * $k, 66 * $k)
            $g.Dispose()
            Save-Png $full (Join-Path $Preview "$name-canvas.png")
            $full.Dispose()
            # 開啟畫面：手機 1080×2400（xxhdpi 的 3 倍），圖示 288dp、只露出中間直徑 192dp 的圓；縮成一半存
            $phone = [LifeSyncIcons]::Compose(360 * 4, 800 * 4, $v.Color, $v.Color, $splashFg, (360 * 4 - $splashFg.Width) / 2, (800 * 4 - $splashFg.Height) / 2, [LifeSyncIcons]::Shape('circle', (360 * 4 - 192 * 4) / 2, (800 * 4 - 192 * 4) / 2, 192 * 4, 0))
            $small = [System.Drawing.Bitmap]::new($phone, 540, 1200)
            Save-Png $small (Join-Path $Preview "$name-splash.png")
            $tiles["$name-splash"] = $small
            $phone.Dispose()
        }

        # 總覽：上面兩排是放大的各種遮罩（正式版、測試版），下面模擬桌面上實際大小（約 56dp）的樣子
        $cell = $view + 24
        $sheetW = $cell * $masks.Count + 24 + 280
        $sheetH = 24 + $cell * 2 + 360
        $sheet = [System.Drawing.Bitmap]::new([int]$sheetW, [int]$sheetH)
        $g = [System.Drawing.Graphics]::FromImage($sheet)
        $g.Clear($page)
        $g.SmoothingMode = 'AntiAlias'
        $g.InterpolationMode = 'HighQualityBicubic'
        $g.TextRenderingHint = 'AntiAliasGridFit'
        $font = [System.Drawing.Font]::new('Microsoft JhengHei', 22)
        $white = [System.Drawing.Brushes]::White
        $row = 0
        foreach ($name in $variants.Keys) {
            $col = 0
            foreach ($mask in $masks.Keys) {
                $g.DrawImage($tiles["$name-$mask"], 24 + $col * $cell, 24 + $row * $cell)
                $col++
            }
            $g.DrawImage($tiles["$name-splash"], [System.Drawing.RectangleF]::new(24 + $col * $cell, 24 + $row * $cell, 130, 288))
            $row++
        }
        # 桌面實際大小：xxhdpi 下約 56dp = 168 像素，下面加上名稱
        $y0 = 24 + $cell * 2 + 20
        $x = 24
        $labels = @{ prod = 'LifeSync'; dev = 'LS 測試版' }
        foreach ($mask in 'circle', 'squircle', 'rounded') {
            foreach ($name in $variants.Keys) {
                $g.DrawImage($tiles["$name-$mask"], [System.Drawing.RectangleF]::new($x, $y0, 168, 168))
                $size = $g.MeasureString($labels[$name], $font)
                $g.DrawString($labels[$name], $font, $white, $x + 84 - $size.Width / 2, $y0 + 176)
                $x += 200
            }
            $x += 40
        }
        $g.Dispose()
        Save-Png $sheet (Join-Path $Preview 'sheet.png')
        $sheet.Dispose()
        foreach ($img in $tiles.Values) { $img.Dispose() }
        $fg.Dispose()
        $splashFg.Dispose()
        Write-Host "預覽圖在 $Preview"
    }
} finally {
    $source.Dispose()
}
