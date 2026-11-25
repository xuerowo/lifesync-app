package com.lifesync.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;
import com.lifesync.app.alarm.PomodoroAlarmPlugin;
import com.lifesync.app.backup.BackupZipPlugin;
import com.lifesync.app.files.FilesPlugin;
import com.lifesync.app.gallery.GalleryCryptoPlugin;
import com.lifesync.app.gallery.GalleryStorePlugin;
import com.lifesync.app.secure.CloudConfigPlugin;
import com.lifesync.app.ui.EdgeInsetsListener;
import com.lifesync.app.webdav.WebDavPlugin;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 這個專案自己寫的 Capacitor 外掛（雲端、圖庫加密、專注計時鬧鐘…）都在這裡登記，
        // 而且一定要在 super.onCreate 之前；npm 安裝的外掛由 `cap sync` 自動登記，不用寫在這裡。
        registerPlugin(WebDavPlugin.class);
        registerPlugin(GalleryCryptoPlugin.class);
        registerPlugin(PomodoroAlarmPlugin.class);
        registerPlugin(FilesPlugin.class);
        registerPlugin(CloudConfigPlugin.class);
        registerPlugin(GalleryStorePlugin.class);
        registerPlugin(BackupZipPlugin.class);
        super.onCreate(savedInstanceState);
        // 畫面延伸到狀態列、手勢列底下，系統列的位置用 --safe-area-inset-* 告訴網頁（ui/EdgeInsets.kt）。
        // 要在 super.onCreate 之後：那時 WebView 和 bridge 才建好。
        EdgeInsetsListener.install(this, getBridge());
    }
}
