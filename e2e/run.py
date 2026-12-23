#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""現金收支登記 端到端測試：每次全新隨機資料，驗算稅額與合計，稽核每一顆按鈕。

  python3 e2e/run.py
  E2E_SEED=12345 python3 e2e/run.py     # 重現某次的資料

一律跑 ?mode=local（本機 mock），不碰真試算表。
種子資料由本測試注入 window.__E2E_DATA，不使用 js/demo-data.js 的示範值。

假日期：系統的日期欄預設「今天」，而測試資料的月份是隨機抽的。
用 add_init_script 把 window.Date 挪到資料月份的某一天，
預設日期才對得上，「月結鎖定擋新增」也才驗得到。
"""
import json
import os
import re
import socket
import subprocess
import tempfile
import urllib.request
import sys
import time
import zipfile

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dataset import make_dataset, expectations, split_tax, summarize, next_seq, money  # noqa: E402
from clickmap import ClickMap, KEY_JS                                                  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, 'e2e', 'artifacts')
PORT = int(os.environ.get('E2E_PORT', '8931'))
BASE = 'http://localhost:%d' % PORT

RESULTS = []
CM = ClickMap()
ENGINE = ''      # 目前這輪是哪個引擎，失敗摘要要看得出來


def check(name, ok, detail=''):
    RESULTS.append(((('[%s] ' % ENGINE) if ENGINE else '') + name, bool(ok), str(detail)))
    print(('✅ ' if ok else '❌ ') + name + (('　' + str(detail)) if (detail and not ok) else ''))


def shot(page, name):
    os.makedirs(SHOTS, exist_ok=True)
    prefix = (ENGINE.split('／')[0].lower() + '-') if ENGINE else ''
    page.screenshot(path=os.path.join(SHOTS, prefix + name + '.png'), full_page=True)


def click(page, selector, verified):
    k = page.evaluate(KEY_JS, selector)
    try:
        page.click(selector, timeout=3000)
    except Exception:
        page.evaluate("(s) => { const e = document.querySelector(s); if (e) e.click(); }", selector)
    if k:
        CM.mark(k, verified)


def text(page, sel):
    return page.evaluate("(s) => { const e = document.querySelector(s); return e ? e.textContent.trim() : ''; }", sel)


def val(page, sel):
    return page.evaluate("(s) => { const e = document.querySelector(s); return e ? e.value : ''; }", sel)


def rows_state(page):
    return page.evaluate("() => window.App.State.rows.map(r => ({...r}))")


def wait_idle(page, sel='#btn-submit', timeout=15000):
    """等 Busy.run 跑完——按鈕文字回到原樣、可以再按為止。"""
    page.wait_for_function(
        "(s) => { const b = document.querySelector(s);"
        "        return b && !b.disabled && b.textContent.indexOf('送出中') < 0"
        "               && b.textContent.indexOf('已記錄') < 0; }",
        arg=sel, timeout=timeout)


def main():
    seed = os.environ.get('E2E_SEED')
    data = make_dataset(int(seed) if seed else None)
    exp = expectations(data)
    print('=' * 72)
    print('隨機種子 E2E_SEED=%d　店別 %s　月份 %s　通行碼 %s'
          % (data['seed'], data['store'], data['month'], data['passcode']))
    print('既有 %d 筆（支出合計 %s／收入合計 %s）'
          % (exp['count'], exp['expense_text'], exp['income_text']))
    print('=' * 72)

    srv = subprocess.Popen([sys.executable, '-m', 'http.server', str(PORT), '--directory', ROOT],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1.2)
    try:
        with sync_playwright() as pw:
            for label, engine in targets():
                print('\n' + '━' * 72)
                print('引擎：%s' % label)
                print('━' * 72)
                run_suite(pw, engine, label, data, exp)
                run_cloud(pw, engine, label, data)
    finally:
        srv.terminate()

    failed = [r for r in RESULTS if not r[1]]
    print('\n' + '=' * 72)
    print('共 %d 項檢查，通過 %d，失敗 %d' % (len(RESULTS), len(RESULTS) - len(failed), len(failed)))
    if failed:
        print('\n失敗項目：')
        for n, _, d in failed:
            print('  ❌ %s　%s' % (n, d))
        print('\n重現這組資料：E2E_SEED=%d /usr/bin/python3 e2e/run.py' % data['seed'])
    print('=' * 72)
    return 1 if failed else 0


def targets():
    """跑哪些引擎。

    店長與 Eason 用 iPhone，iPhone 上所有瀏覽器都是 WebKit；會計用電腦匯出。
    只測 Chromium 等於只證明了會計那半邊——2026-09-09 店長登不進去，畫面上那句
    「The string did not match the expected pattern.」就是 WebKit 專屬的訊息，
    在 Chromium 上永遠看不到。所以預設兩個引擎都跑。

    E2E_BROWSER=chromium|webkit 可以只跑一個（除錯時省時間）。
    """
    want = os.environ.get('E2E_BROWSER', 'both')
    all_targets = [('Chromium／桌面', 'chromium'), ('WebKit／iPhone', 'webkit')]
    if want in ('chromium', 'webkit'):
        return [t for t in all_targets if t[1] == want]
    return all_targets


def wait_btn(page, sel, label, timeout=15000):
    """等按鈕回到原本的字（Busy.run 跑完、成功字樣收掉）。比 wait_idle 嚴：它不會在「儲存中」就放行。"""
    page.wait_for_function(
        "([s, l]) => { const b = document.querySelector(s); return b && !b.disabled && b.textContent.trim() === l; }",
        arg=[sel, label], timeout=timeout)


STORE_HAS = """(p) => { const v = [];
  for (const st of [localStorage, sessionStorage]) for (let i = 0; i < st.length; i++) v.push(st.key(i) + '=' + st.getItem(st.key(i)));
  return v.some(x => x.indexOf(p) >= 0); }"""


def open_settings(page, why):
    click(page, '#btn-open-settings', why)
    page.wait_for_selector('#view-settings:not([hidden])')


def unlock_settings(page, admin_pass, why='讀取設定'):
    page.fill('#set-admin-pass', admin_pass)
    click(page, '#btn-set-load', why)
    wait_btn(page, '#btn-set-load', '讀取設定')


def acct_flow(page, month, tag):
    """會計跨店明細與匯出：只用管理通行碼就能選店→看當月明細→匯出，檔名帶店名。"""
    check(tag + '管理通行碼解鎖後出現「各店明細與匯出」', page.evaluate("() => !document.getElementById('acct-card').hidden"))
    check(tag + '店別下拉至少一家', page.evaluate("() => document.querySelectorAll('#acct-store option').length >= 1"))
    check(tag + '讀取明細前不能下載', page.evaluate("() => document.getElementById('btn-acct-export').disabled"))
    page.select_option('#acct-store', index=0)
    CM.mark(page.evaluate(KEY_JS, '#acct-store'), '選店別')
    page.fill('#acct-month', month)
    click(page, '#btn-acct-load', tag + '會計讀取所選店當月明細')
    wait_btn(page, '#btn-acct-load', '讀取該店當月明細')
    check(tag + '讀取後顯示筆數與合計', '筆' in text(page, '#acct-info') and '支出' in text(page, '#acct-info'), text(page, '#acct-info'))
    check(tag + '讀取後才能下載', page.evaluate("() => !document.getElementById('btn-acct-export').disabled"))
    with page.expect_download(timeout=15000) as dl:
        click(page, '#btn-acct-export', tag + '會計匯出所選店當月 Excel')
    fname = dl.value.suggested_filename
    store_name = page.evaluate("() => document.getElementById('acct-store').selectedOptions[0].getAttribute('data-name')")
    check(tag + '會計匯出檔名帶店名與月份且是 xlsx', fname.endswith('.xlsx') and store_name in fname and month in fname, fname)
    wait_btn(page, '#btn-acct-export', '下載 Excel')


def run_settings(page, data):
    """設定頁（local）：管理通行碼、科目增改、兩次確認、回記帳頁看到新科目。"""
    # 快照背景更新被後端明確拒絕（被鎖）時，要講白話原因，不能一律說「連不上後端」
    page.add_init_script("""
      if (localStorage.getItem('__e2e_locked')) {
        document.addEventListener('DOMContentLoaded', () => {
          window.Api.local.bootstrap = () => Promise.reject(new Error('AUTH_LOCKED'));
        });
      }""")
    page.evaluate("() => localStorage.setItem('__e2e_locked', '1')")
    page.reload(wait_until='networkidle')
    page.wait_for_timeout(1200)
    bar = text(page, '#sync-bar')
    check('快照更新遇 AUTH_LOCKED 講白話原因而不是「連不上」', '鎖住' in bar and '連不上' not in bar, bar)
    check('AUTH_LOCKED 時記住的通行碼不會被洗掉',
          page.evaluate("() => !!localStorage.getItem('cashbook_pass_v1')"))
    page.evaluate("() => localStorage.removeItem('__e2e_locked')")
    page.reload(wait_until='networkidle')
    page.wait_for_function("() => document.getElementById('sync-bar').hidden && !document.getElementById('view-entry').hidden", timeout=8000)
    click(page, '#tabs [data-view="entry"]', '回登記畫面準備開設定頁')
    page.wait_for_selector('#view-entry:not([hidden])')
    check('頁尾有設定入口', page.evaluate("() => !document.getElementById('btn-open-settings').hidden"))
    open_settings(page, '頁尾進入設定頁')
    CM.scan(page, '設定')
    check('設定頁一進來不顯示科目（還沒打管理碼）', page.evaluate("() => document.getElementById('set-form').hidden"))

    unlock_settings(page, 'x-wrong', '管理通行碼打錯')
    check('管理通行碼打錯被擋下', '通行碼' in text(page, '#set-error'), text(page, '#set-error'))
    check('打錯時科目表單不出現', page.evaluate("() => document.getElementById('set-form').hidden"))

    unlock_settings(page, '9999', '管理通行碼正確讀取設定')
    page.wait_for_selector('#set-form:not([hidden])')
    acct_flow(page, data['month'], '')
    CM.scan(page, '設定（已解鎖）')
    got = [l for l in val(page, '#set-expense').split('\n') if l]
    check('設定頁讀出目前的支出科目', got == data['expenseSubjects'], got)

    new_subj = '新科目%d' % data['seed']
    full = val(page, '#set-expense') + '\n' + new_subj
    page.fill('#set-expense', full)
    page.fill('#set-new-store', 'abcd')
    page.fill('#set-new-store2', 'abce')
    click(page, '#btn-set-save', '兩次通行碼不一樣被擋下')
    page.wait_for_timeout(300)
    check('新店長碼兩次不一致被擋下', '不一樣' in text(page, '#set-error'), text(page, '#set-error'))
    page.fill('#set-new-store', 'ab cd')
    page.fill('#set-new-store2', 'ab cd')
    click(page, '#btn-set-save', '新通行碼含空白被擋下')
    page.wait_for_timeout(300)
    check('新通行碼含空白被擋下', '空白' in text(page, '#set-error'), text(page, '#set-error'))
    page.fill('#set-expense', '\n'.join('科%d' % i for i in range(101)))
    click(page, '#btn-set-save', '科目超過 100 個被擋下')
    page.wait_for_timeout(300)
    check('科目超過 100 個前端先擋', '100' in text(page, '#set-error'), text(page, '#set-error'))
    page.fill('#set-expense', '食材\n' + 'x' * 31)
    click(page, '#btn-set-save', '科目名稱過長被擋下')
    page.wait_for_timeout(300)
    check('科目名稱超過 30 字前端先擋', '太長' in text(page, '#set-error'), text(page, '#set-error'))
    page.fill('#set-expense', full)
    page.fill('#set-new-store', '12')
    page.fill('#set-new-store2', '12')
    click(page, '#btn-set-save', '新通行碼太短被擋下')
    page.wait_for_timeout(300)
    check('新通行碼少於 4 碼被擋下', '4 碼' in text(page, '#set-error'), text(page, '#set-error'))
    page.fill('#set-new-store', '')
    page.fill('#set-new-store2', '')
    click(page, '#btn-set-save', '儲存科目')
    wait_btn(page, '#btn-set-save', '儲存設定')
    check('儲存後提示店長下次登入生效', '下次登入生效' in text(page, '#set-ok'), text(page, '#set-ok'))
    click(page, '#btn-set-back', '設定頁回登記畫面')
    page.wait_for_selector('#view-entry:not([hidden])')
    opts = page.evaluate("() => [...document.querySelectorAll('#f-subject option')].map(o => o.value)")
    check('記帳頁科目清單出現新科目', new_subj in opts, opts)


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    p = s.getsockname()[1]
    s.close()
    return p


def run_cloud(pw, engine, label, data):
    """cloud 模式打本機 Node server（真 HTTP、真 SQLite，暫存資料目錄）。

    前面那輪都是 ?mode=local 的假後端，api.js 的 cloud 分支、CORS、錯誤碼、
    設定頁的 adminGet／adminSave 從來沒被真的走過——這輪補上。
    """
    global CM, ENGINE
    CM = ClickMap()
    ENGINE = label + '／cloud'
    seed = data['seed']
    store_pass, admin_pass = 'sp%d' % seed, 'ad%d' % seed
    new_store = 'np%d' % seed
    port = free_port()
    api = 'http://127.0.0.1:%d/cashbook/api' % port
    tmp = tempfile.mkdtemp(prefix='cashbook-e2e-')
    env = dict(os.environ, PORT=str(port), DATA_DIR=tmp, ADMIN_INIT=admin_pass,
               PUBLIC_BASE='http://127.0.0.1:%d/cashbook' % port, ALLOW_ORIGIN=BASE)
    subprocess.check_call(
        ['node', '-e', "const {openDb}=require('./server/db');const {setStorePass}=require('./server/auth');"
                       "const db=openDb(process.env.DATA_DIR);setStorePass(db,process.argv[1]);db.close();", store_pass],
        cwd=ROOT, env=env)
    srv = subprocess.Popen(['node', 'server/index.js'], cwd=ROOT, env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    browser = None
    try:
        up = False
        for _ in range(50):
            try:
                urllib.request.urlopen('http://127.0.0.1:%d/cashbook/health' % port, timeout=1).read()
                up = True
                break
            except Exception:
                time.sleep(0.2)
        check('本機 Node server 起得來', up)
        if not up:
            return
        browser = getattr(pw, engine).launch()
        if engine == 'webkit':
            ctx = browser.new_context(**pw.devices['iPhone 13'])
        else:
            ctx = browser.new_context(viewport={'width': 420, 'height': 900})
        page = ctx.new_page()
        page.on('dialog', lambda d: d.accept('e2e cloud 作廢'))
        page.goto(BASE + '/?api=' + api, wait_until='networkidle')
        page.evaluate("() => { localStorage.clear(); }")
        page.reload(wait_until='networkidle')

        check('?api= 在 localhost 生效並走 cloud', page.evaluate("(a) => window.Config.MODE === 'cloud' && window.Config.GAS_URL === a", api))
        check('cloud 模式不顯示本機測試橫幅', page.evaluate("() => document.getElementById('mode-banner').hidden"))
        # 正式網域上 ?api= 一律忽略：拿 config.js 原始碼配假的 location 跑
        guard = page.evaluate("""async () => {
          const src = await (await fetch('js/config.js')).text();
          const run = (host) => { const w = {}; new Function('window', 'location', src)(w,
            { hostname: host, search: '?api=https%3A%2F%2Fevil.example%2Fx' }); return w.Config; };
          const ok = run('localhost'), bad = run('eason0728.github.io'), tricky = run('localhost.evil.com');
          return { ok: ok.GAS_URL, bad: bad.GAS_URL, tricky: tricky.GAS_URL };
        }""")
        check('正式網域與冒充網域都忽略 ?api=',
              guard['ok'] == 'https://evil.example/x' and 'evil' not in guard['bad'] and 'evil' not in guard['tricky'], guard)

        # 登入
        page.fill('#passcode', 'wrong-pass')
        click(page, '#btn-login', 'cloud 錯誤通行碼被擋')
        wait_idle(page, '#btn-login')
        check('cloud 打錯通行碼進不去', '通行碼' in text(page, '#login-error'), text(page, '#login-error'))
        page.fill('#passcode', store_pass)
        click(page, '#btn-login', 'cloud 正確通行碼登入')
        page.wait_for_selector('#view-entry:not([hidden])', timeout=15000)
        check('cloud 登入成功', True)

        # 記一筆（有發票）
        name = 'cloud測試%d' % seed
        page.fill('#f-name', name)
        page.fill('#f-amount', '1050')
        click(page, '#invoice-toggle [data-inv="1"]', 'cloud 切成統一發票')
        click(page, '#btn-submit', 'cloud 送出一筆')
        wait_idle(page)
        rows = rows_state(page)
        mine = [r for r in rows if r['name'] == name]
        check('cloud 記了一筆且只有一筆', len(mine) == 1, rows)
        if mine:
            r = mine[0]
            check('cloud 稅額拆分正確（未稅 1000／稅 50）', r['net'] == 1000 and r['tax'] == 50 and r['hasInvoice'], r)
            check('cloud 單號格式 YYYY-MM-NNN', re.match(r'^\d{4}-\d{2}-\d{3}$', r['id']) is not None, r['id'])
        check('cloud 本月支出合計 $1,050', '$1,050' in text(page, '#summary-entry'), text(page, '#summary-entry'))

        # 重整後仍在
        page.reload(wait_until='networkidle')
        page.wait_for_function("() => document.getElementById('sync-bar').hidden && !document.getElementById('view-entry').hidden", timeout=15000)
        check('cloud 重整後資料還在', len([r for r in rows_state(page) if r['name'] == name]) == 1, rows_state(page))

        # 作廢
        click(page, '#tabs [data-view="list"]', 'cloud 切到清單')
        page.wait_for_selector('#view-list:not([hidden])')
        page.click('#entry-list .entry >> nth=0')
        page.wait_for_timeout(250)
        click(page, '#entry-list [data-act="void"]', 'cloud 作廢一筆')
        page.wait_for_timeout(1500)
        st = [r for r in rows_state(page) if r['name'] == name]
        check('cloud 作廢後狀態＝作廢且留痕', len(st) == 1 and st[0]['status'] == '作廢' and st[0].get('voidReason') == 'e2e cloud 作廢', st)
        check('cloud 作廢後合計歸零', '$0' in text(page, '#summary-list'), text(page, '#summary-list'))

        # 設定頁：改科目
        click(page, '#tabs [data-view="entry"]', 'cloud 回登記畫面')
        open_settings(page, 'cloud 進設定頁')
        unlock_settings(page, 'nope-nope', 'cloud 管理碼打錯')
        check('cloud 管理通行碼打錯被擋下', '通行碼' in text(page, '#set-error'), text(page, '#set-error'))
        unlock_settings(page, admin_pass, 'cloud 管理碼正確')
        page.wait_for_selector('#set-form:not([hidden])')
        acct_flow(page, page.evaluate("() => window.App.monthOf(window.App.todayISO())"), 'cloud ')
        CM.scan(page, 'cloud 設定（已解鎖）')
        check('管理通行碼不落地（localStorage／sessionStorage 都沒有）', not page.evaluate(STORE_HAS, admin_pass))
        new_subj = '雲端新科目%d' % seed
        page.fill('#set-expense', val(page, '#set-expense') + '\n' + new_subj)
        click(page, '#btn-set-save', 'cloud 儲存科目')
        wait_btn(page, '#btn-set-save', '儲存設定')
        check('cloud 儲存科目成功', '下次登入生效' in text(page, '#set-ok'), text(page, '#set-ok') + text(page, '#set-error'))
        click(page, '#btn-set-back', 'cloud 設定頁回登記')
        opts = page.evaluate("() => [...document.querySelectorAll('#f-subject option')].map(o => o.value)")
        check('cloud 記帳頁出現新科目', new_subj in opts, opts)
        page.reload(wait_until='networkidle')
        page.wait_for_selector('#view-entry:not([hidden])', timeout=15000)
        page.wait_for_function("() => document.getElementById('sync-bar').hidden", timeout=15000)
        opts = page.evaluate("() => [...document.querySelectorAll('#f-subject option')].map(o => o.value)")
        check('cloud 重整後新科目還在（存在後端）', new_subj in opts, opts)

        check('儲存後管理通行碼仍不落地', not page.evaluate(STORE_HAS, admin_pass))

        # adminSave 逾時：先查再說；寫入本身只被呼叫一次（絕不自動重送）
        subj_a, subj_b = '逾時已存%d' % seed, '逾時未存%d' % seed
        open_settings(page, 'cloud 進設定頁驗逾時')
        unlock_settings(page, admin_pass, 'cloud 管理碼（驗逾時）')
        page.wait_for_selector('#set-form:not([hidden])')
        page.evaluate("""() => { const c = window.Api.cloud; window.__origSave = c.adminSave; window.__origGet = c.adminGet;
            window.__saveCalls = 0;
            c.adminSave = function (p, d) { window.__saveCalls++;
              return window.__origSave.call(c, p, d).then(() => { throw new Error('TIMEOUT'); }); }; }""")
        page.fill('#set-expense', val(page, '#set-expense') + '\n' + subj_a)
        click(page, '#btn-set-save', 'cloud 儲存逾時但其實已存好')
        wait_btn(page, '#btn-set-save', '儲存設定')
        calls = page.evaluate("() => window.__saveCalls")
        check('adminSave 逾時只被呼叫一次（不自動重送）', calls == 1, calls)
        check('逾時後自動查到其實已存好並明講', '其實已經存好' in text(page, '#set-ok'), text(page, '#set-ok') + text(page, '#set-error'))
        check('查到已存好時本機科目同步', subj_a in page.evaluate("() => window.App.State.settings.expenseSubjects"))
        page.evaluate("""() => { const c = window.Api.cloud; window.__saveCalls = 0;
            c.adminSave = function () { window.__saveCalls++; return Promise.reject(new Error('TIMEOUT')); };
            c.adminGet = function () { return Promise.reject(new Error('TIMEOUT')); }; }""")
        page.fill('#set-expense', val(page, '#set-expense') + '\n' + subj_b)
        click(page, '#btn-set-save', 'cloud 儲存逾時且查不了')
        wait_btn(page, '#btn-set-save', '儲存設定')
        err = text(page, '#set-error')
        check('查不了時說無法確認、不叫人再按一次', '無法確認' in err and '不要直接再按' in err, err)
        check('查不了時只呼叫一次寫入', page.evaluate("() => window.__saveCalls") == 1)
        check('查不了時不顯示成功訊息', page.evaluate("() => document.getElementById('set-ok').hidden"))
        page.evaluate("() => { const c = window.Api.cloud; c.adminSave = window.__origSave; c.adminGet = window.__origGet; }")
        click(page, '#btn-set-back', 'cloud 設定頁回登記（逾時測試後）')

        # 後端守門（fx1223 CASH）：日期要存在、不可跨月修改、已作廢不可再改／再作廢（作廢原因不被蓋掉）
        fx = page.evaluate("""async () => {
          const P = window.App.State.pass, M = window.App.State.month, Y = M.slice(0, 4), out = {};
          const code = async (f) => { try { const r = await f(); return 'ok:' + (r.row ? r.row.id : ''); } catch (e) { return e.message; } };
          const made = await window.Api.create(P, { date: M + '-10', kind: '支出', subject: '雜支', name: 'e2e 守門', amount: 100, hasInvoice: false });
          const id = made.row.id, seq = made.row.seq;
          out.badCreate = await code(() => window.Api.create(P, { date: '2031-02-31', kind: '支出', subject: '雜支', name: 'e2e 壞日期', amount: 1, hasInvoice: false }));
          out.badUpdate = await code(() => window.Api.update(P, id, { date: M + '-32' }));
          const other = Y + '-' + (M.slice(5) === '01' ? '02' : '01') + '-10';
          out.cross = await code(() => window.Api.update(P, id, { date: other }));
          out.kind = await code(() => window.Api.update(P, id, { kind: '收入' }));
          out.subj = await code(() => window.Api.update(P, id, { subject: '不存在的科目X' }));
          out.sameMonth = await code(() => window.Api.update(P, id, { date: M + '-12' }));
          await window.Api.voidRow(P, id, '第一次原因');
          out.updVoided = await code(() => window.Api.update(P, id, { amount: 999 }));
          out.voidAgain = await code(() => window.Api.voidRow(P, id, '第二次原因'));
          const now = (await window.Api.list(P, M)).rows.find((r) => r.id === id);
          out.after = [now.amount, now.voidReason, now.date, now.seq === seq];
          return out;
        }""")
        check('cloud 不存在的日期（新增）被後端擋下', fx['badCreate'] == 'BAD_INPUT', fx['badCreate'])
        check('cloud 不存在的日期（修改）被後端擋下', fx['badUpdate'] == 'BAD_INPUT', fx['badUpdate'])
        check('cloud 修改日期跨月被後端擋下', fx['cross'] == 'BAD_INPUT', fx['cross'])
        check('cloud 修改收支別被後端擋下', fx['kind'] == 'BAD_INPUT', fx['kind'])
        check('cloud 修改成清單外的科目被後端擋下', fx['subj'] == 'BAD_INPUT', fx['subj'])
        check('cloud 同月內改日期仍可', fx['sameMonth'].startswith('ok:'), fx['sameMonth'])
        check('cloud 已作廢的帳不可再改', fx['updVoided'] == 'BAD_INPUT', fx['updVoided'])
        check('cloud 已作廢的帳不可再作廢', fx['voidAgain'] == 'BAD_INPUT', fx['voidAgain'])
        check('cloud 作廢原因、日期、收據編號都沒被改動',
              fx['after'][0] == 100 and fx['after'][1] == '第一次原因' and fx['after'][2] == page.evaluate("() => window.App.State.month") + '-12' and fx['after'][3], fx['after'])

        # 鎖定月：拒寫
        click(page, '#tabs [data-view="export"]', 'cloud 切到匯出頁')
        click(page, '#btn-lock', 'cloud 鎖定當月')
        page.wait_for_timeout(1200)
        check('cloud 鎖定狀態有顯示', '已鎖定' in text(page, '#lock-state'), text(page, '#lock-state'))
        blocked = page.evaluate("""async () => {
          try { await window.Api.create(window.App.State.pass,
            { date: window.App.State.month + '-10', kind: '支出', subject: '雜支',
              name: 'e2e 鎖定後', amount: 100, hasInvoice: false }); return 'created'; }
          catch (e) { return e.message; } }""")
        check('cloud 鎖定月後端擋下新增', blocked == 'LOCKED', blocked)

        # 改店長碼 → 舊碼失效
        open_settings(page, 'cloud 再進設定頁')
        unlock_settings(page, admin_pass, 'cloud 管理碼再讀取')
        page.wait_for_selector('#set-form:not([hidden])')
        page.fill('#set-new-store', new_store)
        page.fill('#set-new-store2', new_store)
        click(page, '#btn-set-save', 'cloud 儲存新店長碼')
        wait_btn(page, '#btn-set-save', '儲存設定')
        check('cloud 換店長碼成功', '已儲存' in text(page, '#set-ok'), text(page, '#set-ok') + text(page, '#set-error'))
        check('這台裝置記的通行碼同步換成新的',
              page.evaluate("() => localStorage.getItem('cashbook_pass_v1')") == new_store)
        old = page.evaluate("""async (p) => { try { await window.Api.bootstrap(p); return 'ok'; } catch (e) { return e.message; } }""", store_pass)
        check('cloud 舊店長碼登入失敗', old == 'AUTH_FAIL', old)
        page.evaluate("() => localStorage.clear()")
        page.reload(wait_until='networkidle')
        page.fill('#passcode', store_pass)
        click(page, '#btn-login', 'cloud 用舊碼登入')
        wait_idle(page, '#btn-login')
        check('cloud 舊碼在登入畫面被擋下', '通行碼' in text(page, '#login-error')
              and page.evaluate("() => !document.getElementById('view-login').hidden"), text(page, '#login-error'))
        page.fill('#passcode', new_store)
        click(page, '#btn-login', 'cloud 用新碼登入')
        page.wait_for_selector('#view-entry:not([hidden])', timeout=15000)
        check('cloud 新店長碼登入成功', True)

        # 改管理碼 → 舊管理碼被擋、新管理碼可進
        new_admin = 'na%d' % seed
        open_settings(page, 'cloud 進設定頁換管理碼')
        unlock_settings(page, admin_pass, 'cloud 管理碼（換管理碼前）')
        page.wait_for_selector('#set-form:not([hidden])')
        page.fill('#set-new-admin', new_admin)
        page.fill('#set-new-admin2', new_admin)
        click(page, '#btn-set-save', 'cloud 儲存新管理碼')
        wait_btn(page, '#btn-set-save', '儲存設定')
        check('cloud 換管理碼成功', '已儲存' in text(page, '#set-ok'), text(page, '#set-ok') + text(page, '#set-error'))
        check('換管理碼後新舊管理碼都不落地',
              not page.evaluate(STORE_HAS, new_admin) and not page.evaluate(STORE_HAS, admin_pass))
        click(page, '#btn-set-back', 'cloud 設定頁回登記（換管理碼後）')
        open_settings(page, 'cloud 再進設定頁驗舊管理碼')
        unlock_settings(page, admin_pass, 'cloud 舊管理碼')
        check('cloud 舊管理碼被擋下', '通行碼' in text(page, '#set-error')
              and page.evaluate("() => document.getElementById('set-form').hidden"), text(page, '#set-error'))
        unlock_settings(page, new_admin, 'cloud 新管理碼')
        page.wait_for_selector('#set-form:not([hidden])')
        check('cloud 新管理碼可進設定', True)
        click(page, '#btn-set-back', 'cloud 設定頁回登記（收尾）')
        rep = CM.report()
        check('cloud 輪設定頁按鈕都點過', not rep['missed'], json.dumps(rep['missed'], ensure_ascii=False))
    finally:
        if browser:
            browser.close()
        srv.terminate()
        try:
            srv.wait(timeout=5)
        except Exception:
            srv.kill()
        import shutil
        shutil.rmtree(tmp, ignore_errors=True)
        ENGINE = ''


def run_suite(pw, engine, label, data, exp):
    """一個引擎跑完整套檢查。每輪重開瀏覽器與按鈕覆蓋率統計。"""
    global CM, ENGINE
    CM = ClickMap()
    ENGINE = label

    browser = getattr(pw, engine).launch()
    if engine == 'webkit':
        # 真的用 iPhone 的尺寸與觸控行為跑，不只是換引擎
        ctx = browser.new_context(**pw.devices['iPhone 13'])
    else:
        ctx = browser.new_context(viewport={'width': 420, 'height': 900})

    try:
            # 注入隨機資料，並把「今天」挪進資料月份（日期欄預設今天，月份要對得上）
            fake_day = '%s-15' % data['month']
            ctx.add_init_script("""
              window.__E2E_DATA = %s;
              const FAKE = new Date('%sT10:30:00+08:00').getTime();
              const RealDate = Date;
              const offset = FAKE - RealDate.now();
              function FakeDate(...a) {
                if (a.length === 0) return new RealDate(RealDate.now() + offset);
                return new RealDate(...a);
              }
              FakeDate.prototype = RealDate.prototype;
              FakeDate.now = () => RealDate.now() + offset;
              FakeDate.parse = RealDate.parse;
              FakeDate.UTC = RealDate.UTC;
              window.Date = FakeDate;
            """ % (json.dumps(data, ensure_ascii=False), fake_day))

            page = ctx.new_page()
            page.goto(BASE + '/?mode=local', wait_until='networkidle')
            page.evaluate("() => { localStorage.clear(); }")
            page.reload(wait_until='networkidle')

            run_login(page, data)
            run_entry(page, data, exp)
            run_list(page, data)
            run_export(page, data)
            run_lock(page, data)
            run_photo_warning(page)
            run_auto_retry(page)
            run_timeout_recovery(page, data)
            run_version_badge(page)
            run_snapshot_boot(page)
            run_settings(page, data)

            report(page)
    finally:
        browser.close()
        ENGINE = ''


# ---------- 各段流程 ----------

def run_login(page, data):
    CM.scan(page, '登入')
    check('本機測試模式橫幅有出現', page.evaluate("() => !document.getElementById('mode-banner').hidden"))

    page.fill('#passcode', '0' * 4 if data['passcode'] != '0000' else '1111')
    click(page, '#btn-login', '錯誤通行碼被擋下')
    page.wait_for_timeout(800)
    check('打錯通行碼進不去', page.evaluate("() => !document.getElementById('view-login').hidden"),
          '錯碼卻進去了')
    check('錯碼有顯示訊息', '通行碼' in text(page, '#login-error'), text(page, '#login-error'))

    page.fill('#passcode', data['passcode'])
    click(page, '#btn-login', '正確通行碼進入登記畫面')
    # 進不去就直接中止並印 FAIL——裁判要報告失敗，不是自己 crash 掉。
    # 2026-09-08：常用項目裡混了 Number 名稱時，登入會炸在 renderChips，
    # 當時測試是整支例外結束，看不出是哪一項壞了。
    try:
        page.wait_for_selector('#view-entry:not([hidden])', timeout=15000)
        entered = True
    except Exception as e:
        entered = False
        print('　　登入卡住了，畫面錯誤訊息：%s' % text(page, '#login-error'))
    check('正確通行碼可以進入', entered, text(page, '#login-error'))
    if not entered:
        raise SystemExit(report_and_exit())
    # 常用項目裡混了 Number 與 None 的名稱（試算表會這樣回），登入不能因此炸掉
    check('髒型別的常用項目不會擋住登入', text(page, '#login-error') == '',
          text(page, '#login-error'))
    shot(page, '01-登記畫面')


def run_entry(page, data, exp):
    CM.scan(page, '登記')

    # 三個數字
    summary = text(page, '#summary-entry')
    check('本月支出合計正確', exp['expense_text'] in summary, '畫面=%s 期望=%s' % (summary, exp['expense_text']))
    check('本月收入合計正確', exp['income_text'] in summary, '畫面=%s 期望=%s' % (summary, exp['income_text']))
    check('淨額正確', exp['net_text'] in summary, '畫面=%s 期望=%s' % (summary, exp['net_text']))

    # 科目下拉＝注入的科目清單（證明科目沒寫死在程式裡）
    opts = page.evaluate("() => [...document.querySelectorAll('#f-subject option')].map(o => o.value)")
    check('支出科目下拉＝注入的清單', opts == data['expenseSubjects'],
          '畫面=%s 期望=%s' % (opts, data['expenseSubjects']))

    # 日期預設今天（假日期已挪進資料月份）
    check('日期預設今天', val(page, '#f-date') == '%s-15' % data['month'], val(page, '#f-date'))

    # 稅額即時預覽：兩條分支各驗一次
    page.fill('#f-amount', '1000')
    click(page, '#invoice-toggle [data-inv="1"]', '切成統一發票')
    page.wait_for_timeout(150)
    net, tax = split_tax(1000, True)
    tp = text(page, '#tax-preview').replace(',', '')
    check('有發票 1000 → 未稅 %d 稅 %d' % (net, tax), str(net) in tp and str(tax) in tp, tp)

    click(page, '#invoice-toggle [data-inv="0"]', '切成收據／無發票')
    page.wait_for_timeout(150)
    tp = text(page, '#tax-preview').replace(',', '')
    check('無發票 1000 → 未稅 1000 稅 0', '1000' in tp and '0' in tp, tp)

    # 名稱記憶：舊名稱自動帶科目
    known = [a for a in data['toAdd'] if a['known']][0]
    page.fill('#f-name', known['name'])
    page.wait_for_timeout(250)
    check('打過的名稱自動帶出科目', val(page, '#f-subject') == known['subject'],
          '帶出=%s 期望=%s' % (val(page, '#f-subject'), known['subject']))
    check('自動帶入時提示是綠字', 'ok' in page.get_attribute('#subject-hint', 'class'),
          page.get_attribute('#subject-hint', 'class'))

    # 新名稱 → 沒有歷史紀錄
    page.fill('#f-name', '從沒用過的名字%d' % data['seed'])
    page.wait_for_timeout(250)
    check('新項目提示沒有歷史紀錄', '沒有歷史紀錄' in text(page, '#subject-hint'), text(page, '#subject-hint'))
    check('新項目提示是警示樣式', 'warn' in page.get_attribute('#subject-hint', 'class'))

    # 常用快選點一下帶入名稱＋科目
    # 先清空輸入框：上一步剛打完一個不存在的名稱，那時候選本來就會是空的
    page.fill('#f-name', '')
    page.wait_for_timeout(250)
    chips = page.evaluate("() => [...document.querySelectorAll('#name-chips .chip')].map(c => c.dataset.name)")
    check('常用快選有出現且不超過 8 個', 0 < len(chips) <= 8, '%d 個' % len(chips))
    # 數字名稱要被轉成字串照樣顯示得出來，不能整組候選消失
    numeric = [c for c in chips if c and c.isdigit()]
    check('數字型的項目名稱有被正規化成字串',
          page.evaluate("() => window.Memory.recent().every(f => typeof f.name === 'string')"),
          '仍有非字串的 name')
    if chips:
        click(page, '#name-chips .chip', '點快選帶入名稱與科目')
        page.wait_for_timeout(200)
        check('點快選帶入了名稱', val(page, '#f-name') == chips[0], val(page, '#f-name'))

    # 清空重填
    page.fill('#f-amount', '9999')
    before = len(rows_state(page))
    click(page, '#btn-clear', '清空重填')
    page.wait_for_timeout(200)
    check('清空後欄位淨空', val(page, '#f-name') == '' and val(page, '#f-amount') == '')
    check('清空不會動到已存的資料', len(rows_state(page)) == before)

    # 送出三筆（含收入，順便驗收支別切換換科目清單）
    for i, a in enumerate(data['toAdd']):
        if a['kind'] == '收入':
            click(page, '#kind-seg [data-kind="收入"]', '切到收入，科目清單換成收入科目')
            page.wait_for_timeout(200)
            iopts = page.evaluate("() => [...document.querySelectorAll('#f-subject option')].map(o => o.value)")
            check('收入科目下拉＝注入的清單', iopts == data['incomeSubjects'], iopts)
        expected_seq = next_seq(rows_state(page), a['kind'])
        page.fill('#f-name', a['name'])
        page.wait_for_timeout(200)
        page.select_option('#f-subject', a['subject'])
        CM.mark(page.evaluate(KEY_JS, '#f-subject'), '手動選科目')
        page.fill('#f-amount', str(a['amount']))
        if a['hasInvoice']:
            click(page, '#invoice-toggle [data-inv="1"]', '送出前選統一發票')
        else:
            click(page, '#invoice-toggle [data-inv="0"]', '送出前選收據')
        click(page, '#btn-submit', '送出一筆並寫入')
        wait_idle(page)

        last = rows_state(page)[-1]
        net, tax = split_tax(a['amount'], a['hasInvoice'])
        check('第%d筆 金額 %d 寫入正確' % (i + 1, a['amount']), last['amount'] == a['amount'], last['amount'])
        check('第%d筆 未稅 %d／稅額 %d 正確' % (i + 1, net, tax),
              last['net'] == net and last['tax'] == tax, '實得 %s/%s' % (last['net'], last['tax']))
        check('第%d筆 收據編號 %d 正確' % (i + 1, expected_seq), last['seq'] == expected_seq, last['seq'])
        check('第%d筆 送出後金額欄清空' % (i + 1), val(page, '#f-amount') == '')
        check('第%d筆 送出後日期留著' % (i + 1), val(page, '#f-date') != '')

    click(page, '#kind-seg [data-kind="支出"]', '切回支出')
    shot(page, '02-送出後')


def run_list(page, data):
    click(page, '#tabs [data-view="list"]', '切到本月清單')
    page.wait_for_selector('#view-list:not([hidden])')
    page.wait_for_timeout(300)
    CM.scan(page, '清單')

    rows = rows_state(page)
    shown = page.evaluate("() => document.querySelectorAll('#entry-list .entry').length")
    check('清單筆數與資料相符', shown == len(rows), '畫面 %d／資料 %d' % (shown, len(rows)))
    check('清單沒有刪除鍵（刪除一律留痕）',
          page.evaluate("() => !document.querySelector('#entry-list [data-act=\\'delete\\']')"))

    # 排序：日期新的在上
    dates = page.evaluate("() => [...document.querySelectorAll('#entry-list .entry .date')].map(e => e.textContent.trim())")
    check('清單依日期由新到舊', dates == sorted(dates, reverse=True), dates[:5])

    # 點列展開才有操作鍵
    check('收合時沒有操作鍵',
          page.evaluate("() => document.querySelectorAll('#entry-list [data-act]').length") == 0)
    page.click('#entry-list .entry >> nth=0')
    page.wait_for_timeout(250)
    acts = page.evaluate("() => [...document.querySelectorAll('#entry-list [data-act]')].map(b => b.dataset.act)")
    check('點列展開出現修改與作廢', sorted(set(acts)) == ['edit', 'void'], acts)
    CM.scan(page, '清單（展開）')

    # 修改一筆：改金額與發票別，驗重新拆稅
    target = page.evaluate("() => document.querySelector('#entry-list .entry.open').dataset.id")
    before = [r for r in rows_state(page) if r['id'] == target][0]
    new_amount = before['amount'] + 137
    new_invoice = not before['hasInvoice']
    click(page, '#entry-list [data-act="edit"]', '展開行內編輯表單')
    page.wait_for_timeout(250)
    CM.scan(page, '清單（編輯表單）')
    page.fill('#entry-list .entry.open [data-f="amount"]', str(new_amount))
    page.select_option('#entry-list .entry.open [data-f="hasInvoice"]', '1' if new_invoice else '0')
    CM.mark(page.evaluate(KEY_JS, '#entry-list .entry.open [data-f=\'hasInvoice\']'), '編輯表單改單據別')
    CM.mark(page.evaluate(KEY_JS, '#entry-list .entry.open [data-f=\'subject\']'), '編輯表單的科目下拉')
    click(page, '#entry-list [data-act="save"]', '儲存修改')
    page.wait_for_timeout(900)
    after = [r for r in rows_state(page) if r['id'] == target][0]
    net, tax = split_tax(new_amount, new_invoice)
    check('修改後金額正確', after['amount'] == new_amount, after['amount'])
    check('修改後重新拆稅正確（未稅 %d／稅 %d）' % (net, tax),
          after['net'] == net and after['tax'] == tax, '實得 %s/%s' % (after['net'], after['tax']))

    # 取消鍵
    page.click('#entry-list .entry >> nth=1')
    page.wait_for_timeout(200)
    click(page, '#entry-list [data-act="edit"]', '再次展開編輯')
    page.wait_for_timeout(250)
    click(page, '#entry-list [data-act="cancel"]', '取消編輯，不寫入')
    page.wait_for_timeout(250)
    check('取消編輯不會改到資料',
          [r for r in rows_state(page) if r['id'] == target][0]['amount'] == new_amount)

    # 修改表單的新行為（fx1223 CASH）：日期欄只能選這筆帳所在的月份；會計刪掉某科目後，舊帳修改時仍選著原科目
    cand = [r for r in rows_state(page) if r['status'] != '作廢'][0]
    ym = cand['date'][:7]
    subj_key = 'incomeSubjects' if cand['kind'] == '收入' else 'expenseSubjects'
    saved_subjects = page.evaluate("(k) => window.App.State.settings[k].slice()", subj_key)
    page.evaluate("""([k, s]) => { const st = window.App.State.settings; st[k] = st[k].filter(x => x !== s);
                                   window.ViewList.render(); }""", [subj_key, cand['subject']])
    row_sel = '#entry-list .entry[data-id="%s"]' % cand['id']
    if not page.evaluate("(s) => !!document.querySelector(s + '.open')", row_sel):
        page.click(row_sel)
        page.wait_for_timeout(250)
    click(page, row_sel + ' [data-act="edit"]', '科目被刪後展開編輯')
    page.wait_for_timeout(250)
    form = row_sel + ' '
    check('科目被會計刪掉後，修改表單仍選著原科目（不跳到第一個）',
          val(page, form + '[data-f="subject"]') == cand['subject'], val(page, form + '[data-f="subject"]'))
    sel_label = page.evaluate("(s) => { const e = document.querySelector(s); return e ? e.selectedOptions[0].textContent : ''; }",
                              form + '[data-f="subject"]')
    check('原科目標示「此科目已停用」', '此科目已停用' in sel_label, sel_label)
    dmin = page.evaluate("(s) => document.querySelector(s).min", form + '[data-f="date"]')
    dmax = page.evaluate("(s) => document.querySelector(s).max", form + '[data-f="date"]')
    check('修改表單的日期欄只能選這筆帳所在的月份',
          dmin == ym + '-01' and dmax[:7] == ym and int(dmax[8:]) >= 28, '%s ~ %s' % (dmin, dmax))
    keep_amount = cand['amount'] + 11
    page.fill(form + '[data-f="amount"]', str(keep_amount))
    click(page, form + '[data-act="save"]', '科目被刪後儲存（科目不變）')
    page.wait_for_timeout(900)
    kept = [r for r in rows_state(page) if r['id'] == cand['id']][0]
    check('存檔後科目沒被悄悄改掉', kept['subject'] == cand['subject'], '%s → %s' % (cand['subject'], kept['subject']))
    check('存檔後金額已更新', kept['amount'] == keep_amount, kept['amount'])
    # 把日期改到別的月份：前端擋下並說明，資料不動
    page.click(row_sel)
    page.wait_for_timeout(250)
    click(page, row_sel + ' [data-act="edit"]', '改日期到別月前展開編輯')
    page.wait_for_timeout(250)
    msgs = []
    page.once('dialog', lambda d: (msgs.append(d.message), d.accept()))
    other = '%04d-%s-10' % (int(ym[:4]) - 1, ym[5:7])
    page.fill(form + '[data-f="date"]', other)
    click(page, form + '[data-act="save"]', '日期改到別月（被擋）')
    page.wait_for_timeout(500)
    check('日期改到別的月份：前端擋下並說明要作廢重記',
          len(msgs) == 1 and '別的月份' in msgs[0] and '作廢' in msgs[0], msgs)
    check('日期改到別的月份：資料沒被動到',
          [r for r in rows_state(page) if r['id'] == cand['id']][0]['date'] == cand['date'])
    click(page, form + '[data-act="cancel"]', '日期改別月被擋後取消編輯')
    page.wait_for_timeout(250)
    page.evaluate("([k, v]) => { window.App.State.settings[k] = v; window.ViewList.render(); }", [subj_key, saved_subjects])
    if page.evaluate("(s) => !!document.querySelector(s + '.open')", row_sel):
        page.click(row_sel + ' .body')   # 收合這一列（點在 .actions 上不會收合，所以點內文）
        page.wait_for_timeout(250)

    # 作廢：合計要變、資料列要留著
    page.on('dialog', lambda d: d.accept('e2e 作廢原因'))
    page.click('#entry-list .entry >> nth=0')
    page.wait_for_timeout(250)
    voided_id = page.evaluate("() => document.querySelector('#entry-list .entry.open').dataset.id")
    v_before = [r for r in rows_state(page) if r['id'] == voided_id][0]
    n_before = len(rows_state(page))
    s_before = summarize(rows_state(page))
    click(page, '#entry-list [data-act="void"]', '作廢一筆')
    page.wait_for_timeout(1200)

    after_rows = rows_state(page)
    v_after = [r for r in after_rows if r['id'] == voided_id][0]
    s_after = summarize(after_rows)
    key = 'income' if v_before['kind'] == '收入' else 'expense'
    check('作廢後資料列沒有被刪掉', len(after_rows) == n_before, '%d → %d' % (n_before, len(after_rows)))
    check('作廢的那筆狀態＝作廢', v_after['status'] == '作廢', v_after['status'])
    check('作廢有記下時間', bool(v_after.get('voidedAt')))
    check('作廢有記下原因', bool(v_after.get('voidReason')), v_after.get('voidReason'))
    check('作廢後合計扣掉那筆金額（%d）' % v_before['amount'],
          s_after[key] == s_before[key] - v_before['amount'],
          '%d → %d' % (s_before[key], s_after[key]))
    check('作廢那列仍在畫面上',
          page.evaluate("(id) => !!document.querySelector('#entry-list .entry.voided[data-id=\\'' + id + '\\']')", voided_id))
    check('作廢後那列沒有操作鍵',
          page.evaluate("(id) => !document.querySelector('.entry[data-id=\\'' + id + '\\'] [data-act]')", voided_id))
    check('畫面合計與重算相符', money(s_after['net']) in text(page, '#summary-list'), text(page, '#summary-list'))
    shot(page, '03-清單與作廢')

    # 月份切換
    page.fill('#list-month', '2020-01')
    page.wait_for_timeout(600)
    check('切到沒有資料的月份顯示空狀態',
          page.evaluate("() => !document.getElementById('list-empty').hidden"))
    page.fill('#list-month', data['month'])
    page.wait_for_timeout(600)


def run_version_badge(page):
    """頁尾要看得到這台裝置在跑哪一版。

    2026-09-09 加的：照片那次除錯有一半時間耗在「不知道對方手上是哪一版」，
    顯示的是快取裡的版本（實際在跑的），不是伺服器上的最新版。
    """
    v = text(page, '#app-version')
    check('頁尾有顯示版本號', bool(re.match(r'^cashbook-v\d+', v or '')), v or '(空的)')

    # 偽造「舊版快取還沒被清掉」的情境：這正是它要解決的場合，
    # 顯示的必須是舊的那一版（使用者實際在跑的），並且叫他關掉重開。
    page.evaluate("() => caches.open('cashbook-v1')")
    page.reload(wait_until='networkidle')
    page.wait_for_timeout(1200)
    # 版本號是元素的第一個文字節點，提示是後面追加的子元素，分開取才驗得準
    first = page.evaluate(
        "() => { const e = document.getElementById('app-version');"
        "  return e && e.firstChild ? e.firstChild.textContent.trim() : ''; }")
    v2 = text(page, '#app-version') or ''
    check('快取裡還有舊版時，顯示的是舊版那個', first == 'cashbook-v1', first or '(空的)')
    check('而且會叫使用者關掉重開', '完全關掉再重開' in v2, v2)
    page.evaluate("() => caches.delete('cashbook-v1')")


SYNC_RECORDER = """
  window.__syncSeen = [];
  document.addEventListener('DOMContentLoaded', () => {
    const bar = document.getElementById('sync-bar');
    if (!bar) return;
    const rec = () => { if (!bar.hidden) window.__syncSeen.push(bar.textContent.trim()); };
    rec();
    new MutationObserver(rec).observe(
      bar, { attributes: true, childList: true, characterData: true, subtree: true });
  });
"""


def run_snapshot_boot(page):
    """重開 app 時要先用上次的資料把畫面開起來，後端在背景更新。

    2026-09-10 加的：登入要等兩趟 Apps Script（實測 4～33 秒），店長每天開好幾次。
    這條路最危險的兩件事都在這裡驗：
      ① 畫面上是舊數字時有沒有講明白（帳本不能讓人分不出新舊）
      ② 走這條路進來之後，ViewEntry.init() 有沒有被綁第二次
         （綁兩次的話點一下「送出這一筆」會記成兩筆帳）
    """
    CM.scan(page, '快照重開')
    click(page, '#tabs [data-view="entry"]', '回登記畫面準備測快照重開')
    page.wait_for_selector('#view-entry:not([hidden])')
    before_sum = text(page, '#summary-entry')
    before_n = len(rows_state(page))

    # 舊後端（還沒 redeploy）不認得 month，回來的不會有 rows。這條退路正是
    # 「前端先上、後端還沒上」那段時間實際跑的路，而它在正常流程裡永遠走不到，
    # 所以這裡刻意把 rows 拿掉走一次——不然它就是下一個沒人測到的分支。
    fallback = page.evaluate("""async () => {
      const month = window.App.monthOf(window.App.todayISO());
      const boot = await window.Api.bootstrap(window.App.State.pass, month);
      delete boot.rows; delete boot.month;          // 假裝後端還是舊版
      await window.App.afterLogin(boot);
      return { rows: window.App.State.rows.length, month: window.App.State.month };
    }""")
    check('後端還是舊版時，會自己補打一趟 list 把明細帶回來',
          fallback['rows'] == before_n, fallback)
    check('後端還是舊版時月份仍然正確',
          fallback['month'] == page.evaluate('() => window.__E2E_DATA.month'), fallback)

    page.add_init_script(SYNC_RECORDER)
    page.reload(wait_until='networkidle')

    entered = True
    try:
        page.wait_for_selector('#view-entry:not([hidden])', timeout=8000)
    except Exception:
        entered = False
    check('重開時不用再打通行碼就進得去', entered, text(page, '#login-error'))
    if not entered:
        return

    seen = page.evaluate("() => window.__syncSeen || []")
    check('先用上次的資料開畫面，而且有講明白是舊的',
          any('上次的資料' in t for t in seen), seen)
    page.wait_for_function(
        "() => document.getElementById('sync-bar').hidden", timeout=8000)
    check('背景更新回來就把提示收掉', page.evaluate(
        "() => document.getElementById('sync-bar').hidden"))
    check('合計與重開前一致', text(page, '#summary-entry') == before_sum,
          '重開前 %s／重開後 %s' % (before_sum, text(page, '#summary-entry')))
    check('明細沒有再打第二趟就在了', len(rows_state(page)) == before_n,
          '重開前 %d 筆／重開後 %d 筆' % (before_n, len(rows_state(page))))

    # 綁兩次事件的話，這一下點擊會記成兩筆
    page.fill('#f-name', '快照重開後測試')
    page.fill('#f-amount', '150')
    click(page, '#btn-submit', '快照重開後送出一筆')
    wait_idle(page)
    after_n = len(rows_state(page))
    check('快照重開後送一筆就只記一筆', after_n == before_n + 1,
          '原本 %d 筆，送一次之後變 %d 筆' % (before_n, after_n))
    shot(page, '06-快照重開')

    # 通行碼被改掉的情況：背景更新會失敗，這時候不能把舊資料留在畫面上裝沒事
    page.evaluate("() => localStorage.setItem('cashbook_pass_v1', '__已被改掉__')")
    page.reload(wait_until='networkidle')
    page.wait_for_timeout(1500)
    check('通行碼失效時會退回登入畫面', page.evaluate(
        "() => !document.getElementById('view-login').hidden"))
    check('通行碼失效時不留著舊資料的畫面', page.evaluate(
        "() => document.getElementById('sync-bar').hidden"))
    check('通行碼失效時把記住的碼忘掉', page.evaluate(
        "() => !localStorage.getItem('cashbook_pass_v1')"))
    check('通行碼失效時把快照清掉', page.evaluate(
        "() => !localStorage.getItem('cashbook_snapshot_v1')"))

    # 收尾：把狀態還原成登入完的樣子，後面的 report 才掃得到同一組畫面
    page.fill('#passcode', page.evaluate("() => window.__E2E_DATA.passcode"))
    click(page, '#btn-login', '通行碼失效後重新登入')
    page.wait_for_selector('#view-entry:not([hidden])', timeout=8000)


def run_photo_warning(page):
    """照片存不進去時，畫面一定要講出來。

    這條線只有 cloud 會走（local 模式不實際上傳照片），跟 2026-09-08 匯出踩到的
    是同一種盲區：後端會回 warning、文案也寫好了，但前端漏接，於是照片天天丟、
    店長到會計全程無聲。這裡把 warning 灌進回應驗 UI，確保它不會再默默壞掉。
    """
    click(page, '#tabs [data-view="entry"]', '回登記畫面驗照片警告')
    page.wait_for_selector('#view-entry:not([hidden])')
    page.evaluate("""() => {
        window.__origCreate = window.Api.create;
        window.Api.create = (pass, p) =>
          window.__origCreate(pass, p).then(res => Object.assign({}, res, { warning: 'PHOTO_FAIL' }));
    }""")
    page.fill('#f-name', '照片失敗測試')
    page.fill('#f-amount', '100')
    click(page, '#btn-submit', '送出一筆（模擬照片存不進去）')
    page.wait_for_timeout(600)
    warn = text(page, '#entry-error')
    check('照片存不進去時畫面有講出來', '照片沒有存成功' in warn, warn or '(沒有任何訊息)')
    check('照片失敗時帳仍然記成功（訊息含收據編號）', '收據編號' in warn, warn)
    check('照片失敗時不會同時跳綠色的成功訊息',
          page.evaluate("() => document.getElementById('entry-ok').hidden"))
    page.evaluate("() => { window.Api.create = window.__origCreate; }")


def run_auto_retry(page):
    """唯讀動作逾時會自動重送一次；寫入動作永遠不會。

    為什麼要有這段：2026-09-25 取樣 19 發，有 5 發（26%）超過前端 20 秒逾時，
    店長看到的就是失敗、得重按。失敗是隨機散落的，重送一次能救回大部分。
    但寫入動作重送會記成兩筆帳，所以這裡最重要的一項不是「重試會動」，
    而是「create 逾時只被呼叫一次」。

    重試刻意寫在 Api 的共用層而不是 cloud 裡面——包進 cloud 的話 local 走不到，
    這一整段就一項都驗不到（匯出、拍照、快照已經在這個坑摔過三次）。
    """
    click(page, '#tabs [data-view="list"]', '切到清單驗自動重試')
    page.wait_for_selector('#view-list:not([hidden])')

    # ① 唯讀：第一趟逾時、第二趟成功
    page.evaluate("""() => {
        window.__origList = window.Api.local.list;
        window.__listCalls = 0;
        window.Api.local.list = function (pass, month) {
            window.__listCalls++;
            if (window.__listCalls === 1) return Promise.reject(new Error('TIMEOUT'));
            return window.__origList.call(window.Api.local, pass, month);
        };
    }""")
    got = page.evaluate("""async () => {
        try { const r = await window.Api.list('1234', window.App.State.month); return !!(r && r.ok); }
        catch (e) { return 'ERR:' + e.message; }
    }""")
    calls = page.evaluate("() => window.__listCalls")
    check('讀取逾時會自動重送一次並成功', got is True, got)
    check('讀取重送剛好一次，不是無限重試', calls == 2, '呼叫了 %s 次' % calls)
    page.evaluate("() => { window.Api.local.list = window.__origList; }")

    # ② 後端有明確回話的錯誤不該重送——再送一百次也是同一個答案
    page.evaluate("""() => {
        window.__origList2 = window.Api.local.list;
        window.__authCalls = 0;
        window.Api.local.list = function () {
            window.__authCalls++;
            return Promise.reject(new Error('AUTH_FAIL'));
        };
    }""")
    err = page.evaluate("""async () => {
        try { await window.Api.list('x', '2026-09'); return 'NO_ERROR'; }
        catch (e) { return e.message; }
    }""")
    calls = page.evaluate("() => window.__authCalls")
    check('通行碼錯不會重送（重送沒有意義）', calls == 1, '呼叫了 %s 次' % calls)
    check('通行碼錯仍然把錯誤丟回上層', err == 'AUTH_FAIL', err)
    page.evaluate("() => { window.Api.local.list = window.__origList2; }")

    # ③ 最重要的一項：寫入逾時絕不自動重送，否則會記成兩筆帳
    page.evaluate("""() => {
        window.__origCreate3 = window.Api.local.create;
        window.__createCalls = 0;
        window.Api.local.create = function () {
            window.__createCalls++;
            return Promise.reject(new Error('TIMEOUT'));
        };
    }""")
    err = page.evaluate("""async () => {
        try {
            await window.Api.create('1234', { date: '2026-09-15', kind: '支出',
                subject: '食材', name: '重送測試', amount: 100, hasInvoice: false });
            return 'NO_ERROR';
        } catch (e) { return e.message; }
    }""")
    calls = page.evaluate("() => window.__createCalls")
    check('★ 寫入逾時絕不自動重送（重送會記成兩筆帳）', calls == 1, '呼叫了 %s 次' % calls)
    check('寫入逾時仍然把錯誤丟回上層', err == 'TIMEOUT', err)
    page.evaluate("() => { window.Api.local.create = window.__origCreate3; }")

    # ④ 重送進行中按鈕要說出來，不然秒數跑到 30 幾會被當成當機
    seen = page.evaluate("""async () => {
        window.Api.retrying = true;
        const btn = document.createElement('button');
        btn.textContent = '測試用';
        document.body.appendChild(btn);
        const p = window.Busy.run(btn, () => new Promise(r => setTimeout(r, 400)));
        await new Promise(r => setTimeout(r, 200));
        const txt = btn.textContent;
        await p;
        btn.remove();
        window.Api.retrying = false;
        return txt;
    }""")
    check('重送進行中按鈕顯示「重試中」', '重試中' in seen, seen)
    check('重送旗標事後有歸零', page.evaluate("() => window.Api.retrying === false"))


def run_timeout_recovery(page, data):
    """逾時之後不要猜，去查；同一份內容重按要帶同一個識別碼。

    2026-09-24 深夜的真實事故：前端 20 秒逾時只中止瀏覽器這一端，後端照樣寫進
    試算表，畫面卻跳「這次沒送出去，請再按一次」。店長照做，收據 73/74/77 外送
    三筆、79/80/83 瓦斯三筆，全進了試算表，隔天一筆一筆作廢。

    兩道防線都在這裡驗：
      B（第一道）＝逾時後自己查一次清單，查到就告訴店長「已經記進去了」
      A（第二道）＝同一份內容重按帶同一個 clientToken，後端據此擋掉第二筆
    """
    click(page, '#tabs [data-view="entry"]', '回登記畫面驗逾時處理')
    page.wait_for_selector('#view-entry:not([hidden])')

    # ① 逾時、但後端其實寫進去了 → 前端要自己查到，並且不能再記一筆
    page.evaluate("""() => {
        window.__origCreate = window.Api.local.create;
        window.__tokens = [];
        window.Api.local.create = function (pass, p) {
            window.__tokens.push(p.clientToken || '(沒有帶)');
            // 照樣寫進「後端」，但對前端假裝逾時——這就是真實世界發生的事
            return window.__origCreate.call(window.Api.local, pass, p)
                     .then(() => Promise.reject(new Error('TIMEOUT')));
        };
    }""")
    page.fill('#f-name', '逾時但其實成功')
    page.fill('#f-amount', '321')
    n_before = len(rows_state(page))
    click(page, '#btn-submit', '送出一筆（模擬逾時但後端成功）')
    page.wait_for_timeout(2500)
    okmsg = text(page, '#entry-ok')
    errmsg = text(page, '#entry-error')
    shown = okmsg + errmsg
    rows_after = rows_state(page)
    hit = [r for r in rows_after if r.get('name') == '逾時但其實成功']
    check('★ 逾時但後端其實成功時，只會有一筆（不是兩筆）', len(hit) == 1, '找到 %d 筆' % len(hit))
    check('逾時後前端有自己去查，不是直接斷定失敗',
          ('已經記' in shown) or ('記錄' in shown), shown[:60] or '(畫面沒有任何訊息)')
    check('不會再跳「這次沒送出去、請再按一次」這種會害人重記的話',
          '沒送出去' not in shown, shown[:60])
    page.evaluate("() => { window.Api.local.create = window.__origCreate; }")

    # ② 同一份內容重按，要帶同一個識別碼（後端才擋得掉）
    page.evaluate("""() => {
        window.__origCreate2 = window.Api.local.create;
        window.__tokens2 = [];
        window.Api.local.create = function (pass, p) {
            window.__tokens2.push(p.clientToken || '(沒有帶)');
            return Promise.reject(new Error('SERVER_ERROR'));   // 讓它失敗，內容留在表單上
        };
    }""")
    page.fill('#f-name', '重按測試')
    page.fill('#f-amount', '111')
    click(page, '#btn-submit', '送出（第一次，會失敗）')
    page.wait_for_timeout(900)
    page.evaluate("() => document.getElementById('btn-submit').click()")
    page.wait_for_timeout(900)
    toks = page.evaluate("() => window.__tokens2")
    check('送出時有帶識別碼', len(toks) >= 2 and all(t != '(沒有帶)' for t in toks), str(toks))
    check('★ 內容沒改而重按，兩次帶同一個識別碼', len(toks) >= 2 and toks[0] == toks[1],
          '%s vs %s' % (toks[0] if toks else '-', toks[1] if len(toks) > 1 else '-'))

    # ③ 改了金額再送 → 必須換新識別碼，否則會被後端誤當成重複而擋掉
    page.fill('#f-amount', '222')
    click(page, '#btn-submit', '改金額後再送')
    page.wait_for_timeout(900)
    toks = page.evaluate("() => window.__tokens2")
    check('★ 改過內容再送要換新識別碼（不然真的想改金額會被當成重複擋掉）',
          len(toks) >= 3 and toks[2] != toks[1], '%s vs %s' % (toks[1], toks[2] if len(toks) > 2 else '-'))
    page.evaluate("() => { window.Api.local.create = window.__origCreate2; }")

    # ④ 成功記完之後再記一筆一模一樣的，要是新的識別碼
    page.evaluate("""() => {
        window.__origCreate3 = window.Api.local.create;
        window.__tokens3 = [];
        window.Api.local.create = function (pass, p) {
            window.__tokens3.push(p.clientToken);
            return window.__origCreate3.call(window.Api.local, pass, p);
        };
    }""")
    page.fill('#f-name', '同樣的東西買兩次')
    page.fill('#f-amount', '99')
    click(page, '#btn-submit', '送出第一筆')
    page.wait_for_timeout(1200)
    page.fill('#f-name', '同樣的東西買兩次')
    page.fill('#f-amount', '99')
    page.evaluate("() => document.getElementById('btn-submit').click()")
    page.wait_for_timeout(1200)
    toks = page.evaluate("() => window.__tokens3")
    check('★ 成功之後再記一筆一樣的，識別碼要是新的（店長真的可能買兩次）',
          len(toks) >= 2 and toks[0] != toks[1], str(toks))
    both = [r for r in rows_state(page) if r.get('name') == '同樣的東西買兩次']
    check('兩筆一樣的都記得下來，沒有被誤擋', len(both) == 2, '記到 %d 筆' % len(both))
    page.evaluate("() => { window.Api.local.create = window.__origCreate3; }")

    # ⑤ 逾時而且連查都查不到 → 要誠實說不確定，不可以叫人再按一次
    page.evaluate("""() => {
        window.__origCreate4 = window.Api.local.create;
        window.__origList4 = window.Api.local.list;
        window.Api.local.create = () => Promise.reject(new Error('TIMEOUT'));
        window.Api.local.list = () => Promise.reject(new Error('TIMEOUT'));
    }""")
    page.fill('#f-name', '完全連不上')
    page.fill('#f-amount', '77')
    click(page, '#btn-submit', '送出（逾時且查不到）')
    page.wait_for_timeout(2500)
    err = text(page, '#entry-error')
    check('查不到時要說「無法確認」，不能謊稱沒送出去',
          ('無法確認' in err) or ('確認' in err), err[:70] or '(沒有訊息)')
    check('這種情況也不可以叫人直接再按一次', '再按一次' not in err, err[:70])
    page.evaluate("""() => {
        window.Api.local.create = window.__origCreate4;
        window.Api.local.list = window.__origList4;
    }""")


def run_export(page, data):
    click(page, '#tabs [data-view="export"]', '切到匯出')
    page.wait_for_selector('#view-export:not([hidden])')
    page.wait_for_timeout(300)
    CM.scan(page, '匯出')

    rows = rows_state(page)
    live = [r for r in rows if r['status'] != '作廢']
    matrix = page.evaluate("() => window.Exporter.buildMatrix(window.App.State.rows)")
    headers = ['店別', '日期', '收支別', '科目', '項目名稱', '未稅價', '稅額', '金額',
               '發票', '收據編號', '收據照片', '填表人', '登記時間']
    check('匯出標題列 13 欄正確', matrix[0] == headers, matrix[0])
    check('匯出筆數＝未作廢筆數（%d）' % len(live), len(matrix) - 5 == len(live), len(matrix) - 5)

    # 逐筆比對內容，而不是只數筆數——數量對但內容錯（例如漏掉作廢那筆卻多出別筆）驗不出來。
    # 匯出檔沒有「單號」欄，所以用 日期／收支別／項目名稱／金額 這組當識別。
    data_rows = matrix[1:1 + len(live)]
    got = sorted((r[1], r[2], r[4], r[7]) for r in data_rows)
    want = sorted((r['date'], r['kind'], r['name'], r['amount']) for r in live)
    check('匯出內容與未作廢資料逐筆相符', got == want,
          '差異：%s' % [x for x in got if x not in want][:3])
    voided = [r for r in rows if r['status'] == '作廢']
    check('作廢的那筆沒有出現在匯出檔',
          all((v['date'], v['kind'], v['name'], v['amount']) not in got
              or sum(1 for w in want if w == (v['date'], v['kind'], v['name'], v['amount']))
                 == sum(1 for g in got if g == (v['date'], v['kind'], v['name'], v['amount']))
              for v in voided))
    check('匯出金額欄是數字型別', isinstance(matrix[1][7], (int, float)), type(matrix[1][7]).__name__)

    s = summarize(rows)
    check('匯出支出合計 %d 正確' % s['expense'], matrix[-3][7] == s['expense'], matrix[-3][7])
    check('匯出收入合計 %d 正確' % s['income'], matrix[-2][7] == s['income'], matrix[-2][7])
    check('匯出淨額 %d 正確' % s['net'], matrix[-1][7] == s['net'], matrix[-1][7])

    # 真的按下載，驗檔案內容。
    # 2026-09-09 起 local 與 cloud 都由瀏覽器就地產 xlsx，所以這段驗的是**正式格式**，
    # 不再是舊版那個只有測試會走的 CSV 分支——匯出這條路徑到此才真正被涵蓋。
    with page.expect_download(timeout=15000) as dl:
        click(page, '#btn-export', '下載檔案')
    download = dl.value
    os.makedirs(SHOTS, exist_ok=True)
    path = os.path.join(SHOTS, 'export.xlsx')
    download.save_as(path)
    check('下載檔名含店別與月份', data['month'] in download.suggested_filename,
          download.suggested_filename)
    check('下載的是 .xlsx', download.suggested_filename.endswith('.xlsx'),
          download.suggested_filename)

    # 不裝 openpyxl：xlsx 本來就是一包 XML，用標準庫拆開看就夠了
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        check('xlsx 結構完整（打得開、有工作表）',
              'xl/worksheets/sheet1.xml' in names, names[:6])
        sheet = z.read('xl/worksheets/sheet1.xml').decode('utf-8')
        shared = (z.read('xl/sharedStrings.xml').decode('utf-8')
                  if 'xl/sharedStrings.xml' in names else '')
    text = sheet + shared
    want_rows = len([r for r in matrix if r])   # 合計前那一列是空的，不會寫進檔案
    check('xlsx 列數與畫面一致（%d 列）' % want_rows,
          sheet.count('<row') == want_rows, '檔案 %d 列' % sheet.count('<row'))
    check('xlsx 含標題列與三個合計',
          all(k in text for k in ('店別', '支出合計', '收入合計', '淨額')), text[:80])
    check('xlsx 的淨額數字正確（%d）' % s['net'], '>%d<' % s['net'] in sheet, s['net'])
    shot(page, '04-匯出')


def run_lock(page, data):
    # 鎖定
    page.on('dialog', lambda d: d.accept())
    click(page, '#btn-lock', '鎖定當月')
    page.wait_for_timeout(1200)
    check('鎖定狀態有顯示', '已鎖定' in text(page, '#lock-state'), text(page, '#lock-state'))

    blocked = page.evaluate("""async () => {
      try { await window.Api.create(window.App.State.pass,
        { date: window.App.State.month + '-10', kind: '支出', subject: '雜支',
          name: 'e2e 鎖定後測試', amount: 100, hasInvoice: false });
        return 'created'; } catch (e) { return e.message; }
    }""")
    check('鎖定後後端擋下新增', blocked == 'LOCKED', blocked)

    click(page, '#tabs [data-view="entry"]', '回登記畫面看鎖定提示')
    page.wait_for_timeout(400)
    check('登記畫面顯示已鎖定提示',
          page.evaluate("() => !document.getElementById('entry-locked').hidden"))
    check('鎖定時送出鍵不能按', page.evaluate("() => document.getElementById('btn-submit').disabled"))

    click(page, '#tabs [data-view="list"]', '看清單的鎖定狀態')
    page.wait_for_timeout(400)
    check('鎖定時清單沒有操作鍵',
          page.evaluate("() => document.querySelectorAll('#entry-list [data-act]').length") == 0)

    # 解鎖
    click(page, '#tabs [data-view="export"]', '回匯出頁解鎖')
    page.wait_for_timeout(300)
    click(page, '#btn-lock', '解除鎖定')
    page.wait_for_timeout(1200)
    check('解鎖後回到可編輯', '可以編輯' in text(page, '#lock-state'), text(page, '#lock-state'))
    CM.scan(page, '匯出（解鎖後）')
    shot(page, '05-月結鎖定')


def report_and_exit():
    """登入就掛掉時提早收尾：印出目前為止的結果，不要留一堆例外堆疊。"""
    failed = [r for r in RESULTS if not r[1]]
    print('\n' + '=' * 72)
    print('共 %d 項檢查，通過 %d，失敗 %d（登入失敗，後續未執行）'
          % (len(RESULTS), len(RESULTS) - len(failed), len(failed)))
    for n, _, d in failed:
        print('  ❌ %s　%s' % (n, d))
    print('=' * 72)
    return 1


def report(page):
    rep = CM.report()
    print('\n--- 按鈕與連結覆蓋 ---')
    print('共登記 %d 個可點元素，實際點過 %d 個，刻意略過 %d 個'
          % (rep['total'], rep['clicked'], len(rep['skipped'])))
    for k, why in rep['skipped'].items():
        print('  ⏭  %s：%s' % (k, why))
    if rep['extra']:
        print('  ⚠️  點過但掃描沒登記（key 算法不一致）：%s' % list(rep['extra'])[:5])
    check('每一顆按鈕都點過並驗證', not rep['missed'],
          '漏了 %s' % json.dumps(rep['missed'], ensure_ascii=False))


if __name__ == '__main__':
    sys.exit(main())
