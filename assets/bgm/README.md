# 選角 BGM

請將選角音樂放到此資料夾：

- `character-select.ogg`

進入本機或線上選角頁會循環播放；進入 VS、戰鬥或離開房間時停止。倉庫目前沒有這支檔，缺檔時選角維持安靜，而且只會請求一次。

# 戰鬥 BGM

正式版使用三首 BGMer 戰鬥配樂，以下按 OGG 內嵌的曲名與作者核對。

- `battle-1.ogg`　[荒波の海戦](https://bgmer.net/music/451/)
- `battle-2.ogg`　[爆発寸前！](https://bgmer.net/music/148/)
- `battle-3.ogg`　[ハードパンチャー](https://bgmer.net/music/033/)

本遊戲將曲目用於戰鬥背景音樂。[BGMer 使用條款](https://bgmer.net/terms/)

格式建議：Opus in Ogg、約 96 kbps（體積小、聽感接近原 192k MP3）。

對戰開始時會隨機選一首循環播放；結束或回首頁會停止。

# 連打音效（建議）

可選：在 `assets/sfx/` 放置越打越痛的音效：

- `hit1.mp3` … `hit5.mp3`

若缺檔，程式會改用現有的 `sfx_hit.mp3` 並提高音量模擬層級。
