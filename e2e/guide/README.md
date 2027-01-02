# 現金帳操作說明（給店長與會計的說明頁）

線上版：<https://claude.ai/code/artifact/1ee19655-542c-446f-8357-71d75f8e8d19>
**改版一律 republish 同一個 URL**，不要另外發一份——店長手上的連結只有這一個。
（現金帳畫面與管理系統都沒有放這個連結，是直接把網址給人。）

## 畫面或流程改了要怎麼重出

```bash
python3 e2e/guide/data.py > /tmp/guide_data.json   # 示範資料（光復店、假廠商假金額）
/usr/bin/python3 e2e/guide/shoot.py                 # 截圖到 e2e/guide/s*.png
/usr/bin/python3 e2e/guide/crop.py                  # 裁切＋轉 base64 → /tmp/guide_imgs.json
python3 e2e/guide/build.py                          # → /tmp/guide.html（單檔），再用 Artifact 發布到同一個 URL
```

暫存檔想放別處就設 `GUIDE_TMP`（四支都認同一個資料夾，`data.py` 的輸出自己導向）。
截圖一律跑 `?mode=local` 並注入假資料——**說明頁上不能出現真實帳目**。

## 檔案

- `data.py`　　　示範資料（新竹光復、7 筆，廠商與金額都是編的）
- `shoot.py`　　 Playwright 截整頁圖
- `crop.py`　　　裁成聚焦片段、壓成 JPEG、轉 base64
- `template.html`　說明頁原稿（樣式與腳本都在裡面），圖片位置是 `{{fig_entry}}` 這類佔位
- `build.py`　　 把圖塞進原稿，產出單檔
- `s*.png`　　　 最近一次的截圖（可重跑產生，不必手動保管）
