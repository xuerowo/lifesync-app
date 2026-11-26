// 圖庫的共用鎖：「清掉沒用到的圖片」和舊的「上傳圖庫」「下載圖庫」、「從資料夾加入圖片」不能同時進行
// （同時進行的話，清理剛算好的「沒用到」清單可能馬上就不對了）。
// 主程序（main.ts）建一把，傳給 cloudManager、sync-images 和清理共用。這個檔案不 import electron。

export interface GalleryLock {
  /** 拿鎖；已經有人拿著時回 null，拿到時回一個放開的函式（可以重複呼叫，只有第一次有效） */
  tryAcquire(): (() => void) | null;
  readonly busy: boolean;
}

export function createGalleryLock(): GalleryLock {
  let held = false;
  return {
    tryAcquire() {
      if (held) return null;
      held = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held = false;
      };
    },
    get busy() {
      return held;
    },
  };
}

/** 拿不到鎖時顯示的話 */
export const GALLERY_BUSY_MESSAGE = '圖庫正在忙（清掉沒用到的圖片、上傳圖庫、下載圖庫或加入圖片進行中），請等它做完再試一次。';
