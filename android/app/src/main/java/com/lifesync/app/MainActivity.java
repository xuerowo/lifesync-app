package com.lifesync.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;
import com.lifesync.app.alarm.PomodoroAlarmPlugin;
import com.lifesync.app.files.FilesPlugin;
import com.lifesync.app.gallery.GalleryCryptoPlugin;
import com.lifesync.app.secure.CloudConfigPlugin;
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
        super.onCreate(savedInstanceState);
    }
}
