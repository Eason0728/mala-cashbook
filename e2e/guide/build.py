# -*- coding: utf-8 -*-
"""template.html ＋ 截圖（crop.py 產的 guide_imgs.json）→ 單一檔案 guide.html。

用法：python3 e2e/guide/build.py [輸出路徑]    預設 $GUIDE_TMP/guide.html（GUIDE_TMP 預設 /tmp）
沒有截圖檔時，圖的位置留空，其餘照出。
"""
import json, os, re, sys

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.environ.get('GUIDE_TMP', '/tmp')

# 模板佔位 → [(crop.py 的圖名, 說明)]
FIGS = {
    'fig_entry': [('name', '打廠商名稱，常用項目與科目會帶出來'), ('amount', '金額、單據與送出')],
    'fig_done': [('done', '送出成功：「已記錄」與收據編號')],
    'fig_open': [('open', '本月清單點開一列，出現「修改」「作廢」')],
}

path = os.path.join(TMP, 'guide_imgs.json')
imgs = json.load(open(path)) if os.path.exists(path) else {}


def figure(m):
    out = []
    for name, cap in FIGS[m.group(1)]:
        if name in imgs:
            out.append('<figure><img src="data:image/jpeg;base64,%s" alt="%s" width="320">'
                       '<figcaption>%s</figcaption></figure>' % (imgs[name], cap, cap))
    return ''.join(out)


html = open(os.path.join(HERE, 'template.html'), encoding='utf-8').read()
html = re.sub(r'\{\{(\w+)\}\}', figure, html)
target = sys.argv[1] if len(sys.argv) > 1 else os.path.join(TMP, 'guide.html')
open(target, 'w', encoding='utf-8').write(html)
print('%s  圖 %d 張  %d KB' % (target, html.count('<img '), len(html.encode('utf-8')) // 1024))
