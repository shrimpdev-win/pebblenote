//! Localized strings for the Rust side: tray menu, window titles, dialogs and error messages.
//! The webview UI has its own dictionaries (src/i18n); both follow the same language setting.

use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Lang {
    Ko = 0,
    En = 1,
    Ja = 2,
    ZhCn = 3,
    ZhTw = 4,
}

impl Lang {
    pub const SETTINGS: [&'static str; 5] = ["ko", "en", "ja", "zh-CN", "zh-TW"];

    pub fn code(self) -> &'static str {
        Self::SETTINGS[self as usize]
    }

    fn from_index(i: u8) -> Self {
        match i {
            0 => Lang::Ko,
            2 => Lang::Ja,
            3 => Lang::ZhCn,
            4 => Lang::ZhTw,
            _ => Lang::En,
        }
    }

    /// Maps a BCP-47 tag ("ko-KR", "zh-Hant-TW", "en-US") to a supported language.
    pub fn from_tag(tag: &str) -> Self {
        let t = tag.to_ascii_lowercase();
        if t.starts_with("ko") {
            Lang::Ko
        } else if t.starts_with("ja") {
            Lang::Ja
        } else if t.starts_with("zh") {
            let traditional = ["hant", "-tw", "-hk", "-mo"].iter().any(|m| t.contains(m));
            if traditional { Lang::ZhTw } else { Lang::ZhCn }
        } else {
            Lang::En
        }
    }

    /// Resolves the `language` setting; "system" (or anything unknown) follows Windows.
    pub fn resolve(setting: &str) -> Self {
        match setting {
            "system" | "" => Self::from_tag(&sys_locale::get_locale().unwrap_or_else(|| "en".into())),
            other => Self::from_tag(other),
        }
    }
}

static CURRENT: AtomicU8 = AtomicU8::new(Lang::En as u8);

pub fn set(lang: Lang) {
    CURRENT.store(lang as u8, Ordering::Relaxed);
}

pub fn current() -> Lang {
    Lang::from_index(CURRENT.load(Ordering::Relaxed))
}

/// [ko, en, ja, zh-CN, zh-TW]
const STRINGS: &[(&str, [&str; 5])] = &[
    // Tray
    ("tray.clipboard", ["클립보드 창 열기", "Open the clipboard window", "クリップボード ウィンドウを開く", "打开剪贴板窗口", "開啟剪貼簿視窗"]),
    ("tray.newNote", ["새 메모", "New sticky note", "新しい付箋", "新建便笺", "新增便利貼"]),
    ("tray.detachDesk", ["바탕화면에 붙인 메모 모두 꺼내기", "Detach all desktop-attached notes", "デスクトップに貼った付箋をすべて取り出す", "取下所有贴到桌面的便笺", "取下所有貼到桌面的便利貼"]),
    ("tray.toggleNotes", ["모든 메모 보이기/숨기기", "Show/hide all notes", "すべての付箋を表示/非表示", "显示/隐藏所有便笺", "顯示/隱藏所有便利貼"]),
    ("tray.library", ["메모 보관함 열기", "Open note library", "メモ一覧を開く", "打开便笺库", "開啟便利貼庫"]),
    ("tray.pause", ["클립보드 기록 일시정지", "Pause clipboard history", "クリップボード記録を一時停止", "暂停记录剪贴板", "暫停記錄剪貼簿"]),
    ("tray.settings", ["설정", "Settings", "設定", "设置", "設定"]),
    ("tray.help", ["사용법", "Help", "使い方", "使用说明", "使用說明"]),
    ("tray.quit", ["종료", "Quit", "終了", "退出", "結束"]),
    ("app.name", ["페블노트", "PebbleNote", "PebbleNote", "PebbleNote", "PebbleNote"]),
    ("tray.tooltipPaused", ["페블노트 (기록 일시정지)", "PebbleNote (history paused)", "PebbleNote（記録一時停止中）", "PebbleNote（已暂停记录）", "PebbleNote（已暫停記錄）"]),
    // Window titles
    ("title.flyout", ["페블노트 클립보드", "PebbleNote Clipboard", "PebbleNote クリップボード", "PebbleNote 剪贴板", "PebbleNote 剪貼簿"]),
    ("title.note", ["페블노트 메모", "PebbleNote Note", "PebbleNote 付箋", "PebbleNote 便笺", "PebbleNote 便利貼"]),
    ("title.notePanel", ["페블노트 메모 설정", "PebbleNote Note Settings", "PebbleNote 付箋の設定", "PebbleNote 便笺设置", "PebbleNote 便利貼設定"]),
    ("title.tagPanel", ["페블노트 태그", "PebbleNote Tags", "PebbleNote タグ", "PebbleNote 标签", "PebbleNote 標籤"]),
    ("title.bulkPanel", ["페블노트 여러 항목 선택", "PebbleNote Multi-select", "PebbleNote 複数選択", "PebbleNote 多选操作", "PebbleNote 多選操作"]),
    ("title.library", ["페블노트 메모 보관함", "PebbleNote Note Library", "PebbleNote メモ一覧", "PebbleNote 便笺库", "PebbleNote 便利貼庫"]),
    ("title.settings", ["페블노트 설정", "PebbleNote Settings", "PebbleNote 設定", "PebbleNote 设置", "PebbleNote 設定"]),
    ("title.welcome", ["페블노트 시작하기", "Welcome to PebbleNote", "PebbleNote へようこそ", "欢迎使用 PebbleNote", "歡迎使用 PebbleNote"]),
    // Dialogs
    ("dlg.clipZip", ["선택한 클립보드 기록 ZIP 저장", "Save selected clipboard history as ZIP", "選択した履歴をZIPで保存", "将所选剪贴板历史保存为 ZIP", "將所選剪貼簿歷史儲存為 ZIP"]),
    ("err.clipZipSelection", ["다운로드할 기록을 다시 선택해 주세요.", "Select the history items to download again.", "ダウンロードする履歴を選び直してください。", "请重新选择要下载的记录。", "請重新選擇要下載的記錄。"]),
    ("err.clipZipSource", ["원본 파일을 읽지 못했습니다: {path}\n{e}", "Could not read source file: {path}\n{e}", "元のファイルを読み込めませんでした: {path}\n{e}", "无法读取源文件：{path}\n{e}", "無法讀取來源檔案：{path}\n{e}"]),
    ("err.clipZipRegular", ["바로 연결된 일반 파일·폴더만 압축할 수 있습니다. 링크나 연결 폴더는 제외하고 다시 선택해 주세요.", "Only regular files and folders can be archived. Deselect links or junctions and retry.", "通常のファイルとフォルダーのみ圧縮できます。リンクやジャンクションを除いて再試行してください。", "只能压缩常规文件和文件夹。请取消选择链接或联接后重试。", "只能壓縮一般檔案與資料夾。請取消選取連結或接合點後重試。"]),
    ("err.clipZipLimit", ["파일이 너무 많거나 폴더가 너무 깊습니다. 나누어 다운로드해 주세요.", "Too many files or folders are nested too deeply. Download smaller selections.", "ファイル数またはフォルダー階層が多すぎます。分けてダウンロードしてください。", "文件过多或文件夹嵌套过深。请分批下载。", "檔案過多或資料夾巢狀層級過深。請分批下載。"]),
    ("err.clipZipTarget", ["ZIP 저장 위치가 선택한 원본 파일과 같습니다. 다른 이름이나 폴더를 선택해 주세요.", "The ZIP destination is a selected source file. Choose another name or folder.", "ZIPの保存先が選択した元ファイルと同じです。別の名前やフォルダーを選んでください。", "ZIP 保存位置与所选源文件相同。请选择其他名称或文件夹。", "ZIP 儲存位置與所選來源檔案相同。請選擇其他名稱或資料夾。"]),
    ("err.clipZipChanged", ["압축 중 원본 파일의 크기가 바뀌었습니다. 다시 시도해 주세요.", "A source file changed size while being archived. Please retry.", "圧縮中に元ファイルのサイズが変わりました。再試行してください。", "压缩时源文件大小发生变化。请重试。", "壓縮時來源檔案大小發生變化。請重試。"]),
    ("dlg.saveImage", ["이미지 저장", "Save image", "画像を保存", "保存图片", "儲存圖片"]),
    ("dlg.pngFilter", ["PNG 이미지", "PNG image", "PNG 画像", "PNG 图片", "PNG 圖片"]),
    ("dlg.export", ["데이터 내보내기", "Export data", "データをエクスポート", "导出数据", "匯出資料"]),
    ("dlg.exportFile", ["페블노트-내보내기", "PebbleNote-export", "PebbleNote-エクスポート", "PebbleNote-导出", "PebbleNote-匯出"]),
    ("dlg.zipFilter", ["ZIP 압축 파일", "ZIP archive", "ZIP ファイル", "ZIP 压缩文件", "ZIP 壓縮檔"]),
    ("dlg.import", ["데이터 가져오기", "Import data", "データをインポート", "导入数据", "匯入資料"]),
    ("dlg.importFilter", ["페블노트 내보내기 파일", "PebbleNote export", "PebbleNote エクスポートファイル", "PebbleNote 导出文件", "PebbleNote 匯出檔"]),
    ("dlg.pickBackup", ["백업 파일 선택", "Choose a backup file", "バックアップファイルを選択", "选择备份文件", "選擇備份檔"]),
    ("dlg.backupFilter", ["페블노트 백업", "PebbleNote backup", "PebbleNote バックアップ", "PebbleNote 备份", "PebbleNote 備份"]),
    ("dlg.pickBackground", ["배경 이미지 선택", "Choose a background image", "背景画像を選択", "选择背景图片", "選擇背景圖片"]),
    ("dlg.pickAppIcon", ["앱 아이콘 이미지 선택", "Choose an app icon image", "アプリアイコン画像を選択", "选择应用图标图片", "選擇應用程式圖示圖片"]),
    ("dlg.imageFilter", ["이미지", "Images", "画像", "图片", "圖片"]),
    ("dlg.pickExcludedApp", ["제외할 앱 선택", "Choose an app to exclude", "除外するアプリを選択", "选择要排除的应用", "選擇要排除的應用程式"]),
    ("dlg.appFilter", ["실행 파일 또는 바로가기", "Programs or shortcuts", "プログラムまたはショートカット", "程序或快捷方式", "程式或捷徑"]),
    // Misc
    ("misc.importSource", ["가져오기", "Import", "インポート", "导入", "匯入"]),
    ("misc.noteFile", ["메모", "note", "付箋", "便笺", "便利貼"]),
    // Errors
    ("err.clipNotFound", ["항목을 찾을 수 없습니다.", "Item not found.", "項目が見つかりません。", "找不到该项目。", "找不到該項目。"]),
    ("err.tagNameEmpty", ["태그 이름을 입력해 주세요.", "Enter a tag name.", "タグ名を入力してください。", "请输入标签名称。", "請輸入標籤名稱。"]),
    ("err.tagNameTooLong", ["태그 이름은 40자 이하로 입력해 주세요.", "Tag names can be at most 40 characters.", "タグ名は40文字以内で入力してください。", "标签名称不能超过 40 个字符。", "標籤名稱不能超過 40 個字元。"]),
    ("err.tagDuplicate", ["같은 이름의 태그가 이미 있습니다.", "A tag with that name already exists.", "同じ名前のタグがすでにあります。", "已存在同名标签。", "已有相同名稱的標籤。"]),
    ("err.tagNotFound", ["태그를 찾을 수 없습니다.", "Tag not found.", "タグが見つかりません。", "找不到该标签。", "找不到該標籤。"]),
    ("err.itemMissing", ["등록한 파일이나 폴더를 찾을 수 없습니다. 옮겼거나 지웠다면 아이콘을 제거한 뒤 다시 등록하세요.", "The registered file or folder can't be found. If it was moved or deleted, remove the icon and add it again.", "登録したファイルまたはフォルダーが見つかりません。移動または削除した場合は、アイコンを削除して登録し直してください。", "找不到已登记的文件或文件夹。如果已移动或删除，请移除图标后重新添加。", "找不到已登錄的檔案或資料夾。如果已移動或刪除，請移除圖示後重新加入。"]),
    ("err.itemLimit", ["메모 하나에는 아이콘을 {n}개까지 등록할 수 있습니다.", "A note can hold up to {n} icons.", "1 つの付箋に登録できるアイコンは {n} 個までです。", "一张便笺最多可登记 {n} 个图标。", "一張便利貼最多可登錄 {n} 個圖示。"]),
    ("err.itemOpen", ["열 수 없습니다: {e}", "Couldn't open it: {e}", "開けませんでした: {e}", "无法打开：{e}", "無法開啟：{e}"]),
    ("dlg.pickItems", ["아이콘으로 등록할 파일 선택", "Choose files to add as icons", "アイコンとして登録するファイルを選択", "选择要添加为图标的文件", "選擇要加入為圖示的檔案"]),
    ("dlg.pickItemFolders", ["아이콘으로 등록할 폴더 선택", "Choose folders to add as icons", "アイコンとして登録するフォルダーを選択", "选择要添加为图标的文件夹", "選擇要加入為圖示的資料夾"]),
    ("err.noteNotFound", ["메모를 찾을 수 없습니다.", "Note not found.", "付箋が見つかりません。", "找不到该便笺。", "找不到該便利貼。"]),
    ("err.ocrUnavailable", ["Windows 문자 인식을 쓸 수 없습니다. 설정 > 시간 및 언어에서 언어 팩의 광학 문자 인식(OCR) 기능을 설치하세요. ({e})", "Windows text recognition is not available. Install the optical character recognition (OCR) feature of a language pack in Settings > Time & language. ({e})", "Windows の文字認識を使用できません。設定 > 時刻と言語で言語パックの光学式文字認識 (OCR) 機能をインストールしてください。({e})", "无法使用 Windows 文字识别。请在“设置 > 时间和语言”中安装语言包的光学字符识别 (OCR) 功能。（{e}）", "無法使用 Windows 文字辨識。請在「設定 > 時間與語言」中安裝語言套件的光學字元辨識 (OCR) 功能。（{e}）"]),
    ("err.ocrNoText", ["이미지에서 글자를 찾지 못했습니다.", "No text was found in the image.", "画像に文字が見つかりませんでした。", "未在图片中找到文字。", "未在圖片中找到文字。"]),
    ("err.noticesMissing", ["라이선스 고지 파일을 찾지 못했습니다. 앱을 다시 설치하세요.", "The license notices file is missing. Reinstall the app.", "ライセンス通知ファイルが見つかりません。アプリを再インストールしてください。", "找不到许可声明文件。请重新安装应用。", "找不到授權聲明檔案。請重新安裝應用程式。"]),
    ("err.noteTooLarge", ["이 항목은 메모 한 장에 담기에 너무 큽니다(최대 4 MB·약 5만 줄). 내용을 나눠서 메모로 만드세요.", "This item is too large for one note (max 4 MB, about 50,000 lines). Split it into smaller notes.", "この項目は付箋 1 枚には大きすぎます（最大 4 MB・約 5 万行）。内容を分けて付箋にしてください。", "该项目过大，无法放入一张便笺（最大 4 MB，约 5 万行）。请拆分后再创建便笺。", "此項目過大，無法放入一張便利貼（最大 4 MB，約 5 萬行）。請拆分後再建立便利貼。"]),
    ("err.noteNotTrashed", ["휴지통의 메모만 영구 삭제할 수 있습니다.", "Only trashed notes can be permanently deleted.", "ごみ箱の付箋のみ完全に削除できます。", "只能永久删除回收站中的便笺。", "只能永久刪除資源回收筒中的便利貼。"]),
    ("err.noteSaveFailed", ["메모 저장을 확인하지 못했습니다. 메모 창에서 오류를 해결한 뒤 다시 시도하세요.", "Could not confirm all notes were saved. Resolve the error in the note window and retry.", "付箋の保存を確認できません。付箋画面のエラーを解決して再試行してください。", "无法确认便笺已保存。请处理便笺窗口中的错误后重试。", "無法確認便利貼已儲存。請處理便利貼視窗中的錯誤後重試。"]),
    ("err.restoreImagesChanged", ["복원을 준비하는 동안 이미지 상태가 바뀌었습니다. 복원을 다시 시도하여 누락 안내를 확인하세요.", "Available images changed while preparing restoration. Retry and review the missing-image warning.", "復元の準備中に画像の状態が変わりました。再試行して不足画像の警告を確認してください。", "准备恢复时图片状态已更改。请重试并确认图片缺失提示。", "準備還原時圖片狀態已變更。請重試並確認圖片缺失提示。"]),
    ("dlg.restoreFile", ["현재 데이터를 이 백업으로 바꿀까요?\n\n{name}\n\n앱이 다시 시작됩니다. 지금 상태도 백업 목록에 남습니다.", "Replace your current data with this backup?\n\n{name}\n\nThe app restarts. Your current state is also kept in the backup list.", "現在のデータをこのバックアップで置き換えますか？\n\n{name}\n\nアプリは再起動します。今の状態もバックアップ一覧に残ります。", "要用此备份替换当前数据吗？\n\n{name}\n\n应用将重新启动。当前状态也会保留在备份列表中。", "要以此備份取代目前的資料嗎？\n\n{name}\n\n應用程式會重新啟動。目前的狀態也會保留在備份清單中。"]),
    ("dlg.restoreMissing", ["이 백업에서 참조하는 이미지 {n}개를 찾을 수 없습니다. 복원하면 해당 이미지가 표시되지 않습니다. 계속 복원할까요?", "This backup references {n} missing images. They will not display after restoration. Continue?", "このバックアップの画像が{n}件見つかりません。復元後に表示できません。続行しますか？", "此备份引用的 {n} 张图片不存在。恢复后无法显示。是否继续？", "此備份引用的 {n} 張圖片不存在。還原後無法顯示。是否繼續？"]),
    ("err.noClipboardImage", ["클립보드에 이미지가 없습니다. 이미지를 먼저 복사하세요.", "There is no image on the clipboard. Copy an image first.", "クリップボードに画像がありません。先に画像をコピーしてください。", "剪贴板中没有图片。请先复制图片。", "剪貼簿中沒有圖片。請先複製圖片。"]),
    ("err.noImageData", ["이미지 데이터가 없습니다.", "No image data.", "画像データがありません。", "没有图片数据。", "沒有圖片資料。"]),
    ("err.imageTooLarge", ["이미지가 너무 큽니다 (최대 50 MB).", "Image is too large (max 50 MB).", "画像が大きすぎます（最大 50 MB）。", "图片过大（最大 50 MB）。", "圖片過大（最大 50 MB）。"]),
    ("err.tooManyBackgrounds", ["배경은 한 번에 최대 64개까지 추가할 수 있습니다.", "Add up to 64 backgrounds at a time.", "背景は一度に64個まで追加できます。", "每次最多添加64个背景。", "每次最多新增64個背景。"]),
    ("err.invalidAppearance", ["잘못된 메모 배경 설정입니다.", "Invalid note appearance setting.", "付箋の背景設定が無効です。", "便笺背景设置无效。", "便利貼背景設定無效。"]),
    ("err.invalidExcludedApp", ["올바른 실행 파일(.exe)을 선택하거나 입력해 주세요.", "Choose or enter a valid executable file (.exe).", "有効な実行ファイル（.exe）を選択または入力してください。", "请选择或输入有效的可执行文件（.exe）。", "請選擇或輸入有效的執行檔（.exe）。"]),
    ("err.shortcutTargetInvalid", ["바로가기가 가리키는 로컬 실행 파일(.exe)을 찾을 수 없습니다.", "Could not find a local executable (.exe) target for this shortcut.", "ショートカットが指すローカルの実行ファイル（.exe）が見つかりません。", "找不到此快捷方式指向的本地可执行文件（.exe）。", "找不到此捷徑指向的本機執行檔（.exe）。"]),
    ("err.windowNotAllowed", ["이 창에서는 해당 작업을 수행할 수 없습니다.", "This action is not allowed from this window.", "このウィンドウではこの操作を実行できません。", "此窗口不允许执行该操作。", "此視窗不允許執行該操作。"]),
    ("err.notImage", ["이미지 항목이 아닙니다.", "This item is not an image.", "画像の項目ではありません。", "该项目不是图片。", "該項目不是圖片。"]),
    ("err.notLink", ["열 수 있는 링크가 아닙니다.", "This is not a link that can be opened.", "開けるリンクではありません。", "这不是可打开的链接。", "這不是可開啟的連結。"]),
    ("err.openLink", ["링크를 열 수 없습니다: {e}", "Could not open the link: {e}", "リンクを開けません: {e}", "无法打开链接：{e}", "無法開啟連結：{e}"]),
    ("err.openFolder", ["폴더를 열 수 없습니다: {e}", "Could not open the folder: {e}", "フォルダーを開けません: {e}", "无法打开文件夹：{e}", "無法開啟資料夾：{e}"]),
    ("err.autostart", ["자동 실행 설정 실패: {e}", "Could not change launch at startup: {e}", "自動起動を設定できません: {e}", "无法设置开机启动：{e}", "無法設定開機啟動：{e}"]),
    ("err.badBackupName", ["잘못된 백업 이름입니다.", "Invalid backup name.", "無効なバックアップ名です。", "备份名称无效。", "備份名稱無效。"]),
    ("err.notBackup", ["페블노트 백업 파일이 아닙니다.", "This is not a PebbleNote backup.", "PebbleNote のバックアップではありません。", "这不是 PebbleNote 备份文件。", "這不是 PebbleNote 備份檔。"]),
    ("err.newerBackup", ["더 새로운 버전의 페블노트에서 만든 백업입니다.", "This backup was made by a newer version of PebbleNote.", "新しいバージョンの PebbleNote で作成されたバックアップです。", "该备份由更新版本的 PebbleNote 创建。", "此備份由較新版本的 PebbleNote 建立。"]),
    ("err.notExport", ["페블노트 내보내기 파일이 아닙니다.", "This is not a PebbleNote export file.", "PebbleNote のエクスポートファイルではありません。", "这不是 PebbleNote 导出文件。", "這不是 PebbleNote 匯出檔。"]),
    ("err.unsupportedExport", ["지원하지 않는 내보내기 형식입니다.", "Unsupported export format.", "サポートされていないエクスポート形式です。", "不支持的导出格式。", "不支援的匯出格式。"]),
    ("err.entryTooLarge", ["{name} 항목이 너무 큽니다.", "{name} is too large.", "{name} が大きすぎます。", "{name} 过大。", "{name} 過大。"]),
    ("err.shortcutFormat", ["잘못된 단축키 형식입니다: {acc} ({e})", "Invalid shortcut: {acc} ({e})", "無効なショートカットです: {acc} ({e})", "快捷键格式无效：{acc}（{e}）", "快速鍵格式無效：{acc}（{e}）"]),
    ("err.shortcutTaken", [
        "{acc} 단축키를 등록할 수 없습니다. 다른 앱이 사용 중일 수 있습니다. ({e})",
        "Could not register {acc}. Another app may already be using it. ({e})",
        "{acc} を登録できません。他のアプリが使用している可能性があります。({e})",
        "无法注册 {acc}，可能已被其他应用占用。（{e}）",
        "無法註冊 {acc}，可能已被其他應用程式使用。（{e}）",
    ]),
    ("err.shortcutRemove", [
        "{acc} 단축키를 해제하지 못했습니다. ({e})",
        "Could not release {acc}. ({e})",
        "{acc} の登録を解除できませんでした。({e})",
        "无法取消注册 {acc}。（{e}）",
        "無法取消註冊 {acc}。（{e}）",
    ]),
    ("err.shortcutRecovery", [
        "{e} 이전 단축키 상태를 완전히 복구하지 못했습니다. 다시 시도하세요. ({recovery})",
        "{e} The previous shortcut state could not be fully restored. Please retry. ({recovery})",
        "{e} 以前のショートカットの状態を完全に復元できませんでした。再試行してください。({recovery})",
        "{e} 未能完全恢复之前的快捷键状态。请重试。（{recovery}）",
        "{e} 未能完全還原先前的快速鍵狀態。請重試。（{recovery}）",
    ]),
    ("err.shortcutBusy", [
        "단축키를 변경하는 중입니다. 잠시 후 다시 시도하세요.",
        "Shortcuts are being updated. Please retry shortly.",
        "ショートカットを変更中です。しばらくしてから再試行してください。",
        "正在更新快捷键，请稍后重试。",
        "正在更新快速鍵，請稍後重試。",
    ]),
    ("err.shortcutDuplicate", [
        "{acc}는 이미 다른 동작에 지정되어 있습니다.",
        "{acc} is already assigned to another action.",
        "{acc} は既に別の操作に割り当てられています。",
        "{acc} 已分配给其他操作。",
        "{acc} 已指派給其他動作。",
    ]),
    // Startup failures (PRD-0.2 A-01)
    ("startup.failed", [
        "페블노트를 시작하지 못했습니다. 데이터는 그대로 두었고 새 데이터베이스를 만들지 않았습니다.\n\n원인: {e}\n\n데이터 폴더: {data}\n로그 폴더: {logs}",
        "PebbleNote could not start. Your data was left untouched and no new database was created.\n\nCause: {e}\n\nData folder: {data}\nLog folder: {logs}",
        "PebbleNote を起動できませんでした。データはそのままで、新しいデータベースは作成していません。\n\n原因: {e}\n\nデータフォルダー: {data}\nログフォルダー: {logs}",
        "PebbleNote 无法启动。数据保持原样，未创建新的数据库。\n\n原因：{e}\n\n数据文件夹：{data}\n日志文件夹：{logs}",
        "PebbleNote 無法啟動。資料保持原狀，未建立新的資料庫。\n\n原因：{e}\n\n資料夾：{data}\n記錄檔資料夾：{logs}",
    ]),
    ("startup.newerSchema", [
        "이 데이터는 더 새로운 버전의 페블노트(데이터 형식 v{found})에서 만들어졌습니다. 이 버전은 v{supported}까지 읽을 수 있습니다.\n\n최신 버전을 설치하세요. 데이터는 그대로 두었습니다.\n\n데이터 폴더: {data}",
        "This data was created by a newer version of PebbleNote (data format v{found}). This version reads up to v{supported}.\n\nInstall the latest version. Your data was left untouched.\n\nData folder: {data}",
        "このデータは新しいバージョンの PebbleNote（データ形式 v{found}）で作成されました。このバージョンは v{supported} まで読み込めます。\n\n最新バージョンをインストールしてください。データはそのままです。\n\nデータフォルダー: {data}",
        "此数据由更新版本的 PebbleNote（数据格式 v{found}）创建。当前版本最高支持 v{supported}。\n\n请安装最新版本。数据保持原样。\n\n数据文件夹：{data}",
        "此資料由較新版本的 PebbleNote（資料格式 v{found}）建立。目前版本最多支援 v{supported}。\n\n請安裝最新版本。資料保持原狀。\n\n資料夾：{data}",
    ]),
    ("startup.restoreSkipped", [
        "선택한 백업을 복원하지 못해 지금 데이터로 시작합니다. 현재 데이터는 바뀌지 않았습니다.\n\n원인: {e}\n\n복원하려던 파일은 여기에 남겨 두었습니다: {path}",
        "The selected backup could not be restored, so PebbleNote starts with your current data, unchanged.\n\nCause: {e}\n\nThe backup file was kept here: {path}",
        "選択したバックアップを復元できなかったため、現在のデータで起動します。現在のデータは変更されていません。\n\n原因: {e}\n\n復元しようとしたファイルはここに残しました: {path}",
        "无法恢复所选备份，将使用当前数据启动。当前数据未被更改。\n\n原因：{e}\n\n要恢复的文件保留在：{path}",
        "無法還原所選備份，將使用目前的資料啟動。目前的資料未被變更。\n\n原因：{e}\n\n要還原的檔案保留在：{path}",
    ]),
    ("startup.crash", [
        "페블노트에 예기치 않은 오류가 생겨 종료합니다. 저장된 메모와 기록은 그대로 있습니다.\n\n로그 폴더: {logs}",
        "PebbleNote hit an unexpected error and will close. Saved notes and history are kept.\n\nLog folder: {logs}",
        "PebbleNote で予期しないエラーが発生したため終了します。保存済みの付箋と履歴は残っています。\n\nログフォルダー: {logs}",
        "PebbleNote 遇到意外错误，即将关闭。已保存的便笺和记录仍然保留。\n\n日志文件夹：{logs}",
        "PebbleNote 發生未預期的錯誤，即將關閉。已儲存的便利貼與記錄仍會保留。\n\n記錄檔資料夾：{logs}",
    ]),
];

/// Looks up `key` in the current language; unknown keys are returned as-is.
pub fn t(key: &str) -> String {
    let lang = current() as usize;
    STRINGS.iter().find(|(k, _)| *k == key).map_or_else(|| key.to_string(), |(_, v)| v[lang].to_string())
}

/// `t` with `{name}` placeholders filled in.
pub fn tf(key: &str, vars: &[(&str, &dyn std::fmt::Display)]) -> String {
    vars.iter().fold(t(key), |s, (name, value)| s.replace(&format!("{{{name}}}"), &value.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_windows_locales() {
        assert_eq!(Lang::from_tag("ko-KR"), Lang::Ko);
        assert_eq!(Lang::from_tag("ja-JP"), Lang::Ja);
        assert_eq!(Lang::from_tag("zh-CN"), Lang::ZhCn);
        assert_eq!(Lang::from_tag("zh-Hans-SG"), Lang::ZhCn);
        assert_eq!(Lang::from_tag("zh-TW"), Lang::ZhTw);
        assert_eq!(Lang::from_tag("zh-Hant-HK"), Lang::ZhTw);
        assert_eq!(Lang::from_tag("en-GB"), Lang::En);
        assert_eq!(Lang::from_tag("de-DE"), Lang::En);
        assert_eq!(Lang::resolve("ja"), Lang::Ja);
    }

    #[test]
    fn every_string_is_translated_and_placeholders_match() {
        for (key, values) in STRINGS {
            let placeholders = |s: &str| {
                let mut v: Vec<String> = s.match_indices('{').filter_map(|(i, _)| s[i..].find('}').map(|j| s[i..i + j + 1].to_string())).collect();
                v.sort();
                v
            };
            let base = placeholders(values[0]);
            for v in values {
                assert!(!v.is_empty(), "{key} has an empty translation");
                assert_eq!(placeholders(v), base, "{key} placeholders differ in {v}");
            }
        }
    }

    #[test]
    fn formats_placeholders() {
        set(Lang::En);
        assert_eq!(tf("err.entryTooLarge", &[("name", &"a.png")]), "a.png is too large.");
        set(Lang::Ko);
        assert_eq!(t("tray.quit"), "종료");
        assert_eq!(t("no.such.key"), "no.such.key");
    }
}
