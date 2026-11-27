// 手機正式版「雲端設定」表單裡的「怎麼建立應用程式密碼？」說明（第 6 階段計畫 S13）。
// 建議手機另外建一組 Koofr 應用程式密碼，名稱叫「LifeSync 手機」：和電腦用的分開，手機掉了只要撤銷這一組，電腦照常同步。
// Koofr 網站的選單是英文，步驟裡照原樣寫英文名稱，後面括號加中文意思。
// 選單名稱依 Koofr 的說明頁（2026-11-25 查）：
// https://koofr.eu/help/linking-koofr-with-desktops/how-to-generate-an-application-specific-password-in-koofr/
// 說明頁沒有給設定頁的直接網址，所以連結只到 Koofr 網站首頁，由用戶照步驟點進去。
// 純文字，不碰 React；畫面在 src/components/Settings/PhoneCloudSettings.tsx，tests/phoneSettings.test.tsx 有對照。

/** 展開說明的按鈕上的字 */
export const APP_PASSWORD_HELP_TITLE = '怎麼建立應用程式密碼？';

/** 第一段：應用程式密碼是什麼 */
export const APP_PASSWORD_HELP_INTRO =
  '應用程式密碼是 Koofr 另外產生的一組密碼，專門給 LifeSync 這種 App 連線用，不是你登入 Koofr 的密碼。';

/** 建立的步驟（一步一行） */
export const APP_PASSWORD_HELP_STEPS: readonly string[] = [
  '在電腦上用瀏覽器打開 Koofr 網站（下面的連結），登入你的帳號。',
  '按右上角你的頭像，選「Preferences」（偏好設定）。',
  '左邊選「Password」（密碼），往下捲到「App passwords」（應用程式密碼）。',
  '在「Generate new password」（產生新密碼）的框裡打「LifeSync 手機」，按「Generate」（產生）。',
  '把產生出來的密碼填進上面的「應用程式密碼」欄。這組密碼只會顯示這一次，之後就看不到了；忘了的話再產生一組新的就好。',
];

/** 為什麼手機要另外一組 */
export const APP_PASSWORD_HELP_SEPARATE =
  '每台裝置各用一組：這台掉了或不用了，只要在同一頁把這台用的那一組（名稱是「LifeSync 手機」）撤銷，其他裝置用的那一組不受影響。';

/** 其他欄位要填什麼 */
export const APP_PASSWORD_HELP_SAME_AS_DESKTOP =
  'WebDAV 伺服器網址和主密碼，要和你其他裝置填的一模一樣；使用者名稱是你登入 Koofr 用的 Email。';

/** 唯一的外部連結：Koofr 網站 */
export const KOOFR_WEBSITE_URL = 'https://koofr.eu';
export const KOOFR_WEBSITE_LINK_TEXT = '打開 Koofr 網站';
