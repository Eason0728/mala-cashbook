/* 裁判：清單「修改」表單（js/views/list.js editForm / doSave）。用 Node vm 載真的 list.js 進假 window／document，不開瀏覽器。
 * 重現 C9：會計刪掉或改名某科目後，舊帳的科目不在設定清單 → 下拉沒有原科目（瀏覽器會預設選第一個）→ 存檔悄悄改掉科目。
 * 用法：node test/listEdit.test.js */
'use strict';
var fs = require('fs'), path = require('path'), vm = require('vm');
var pass = 0, fail = 0, fails = [];
function eq(name, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else { fail++; fails.push('  ✗ ' + name + '\n      期望 ' + JSON.stringify(want) + '\n      實得 ' + JSON.stringify(got)); }
}

function load(state) {
  var els = {}, handlers = {}, alerts = [], updates = [];
  function el(id) { return els[id] || (els[id] = { id: id, innerHTML: '', textContent: '', hidden: false, value: '', addEventListener: function (t, f) { handlers[id + ':' + t] = f; } }); }
  var win = {
    App: { State: state, isLocked: function () { return false; }, renderSummaries: function () {}, loadMonth: function () { return Promise.resolve(); } },
    Busy: { run: function (btn, fn) { return fn(); } },
    Api: { update: function (pass, id, patch) { updates.push({ id: id, patch: patch }); return Promise.resolve({ ok: true, row: Object.assign({}, state.rows[0], patch) }); }, voidRow: function () { return Promise.resolve(); } },
    alert: function (m) { alerts.push(m); }, confirm: function () { return true; }, prompt: function () { return ''; }
  };
  var ctx = { window: win, document: { getElementById: el } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'views', 'list.js'), 'utf8'), ctx);
  win.ViewList.init();
  function click(act, id, formValues) {
    var li = { dataset: { id: id }, classList: { contains: function () { return false; } }, querySelectorAll: function () { return formValues || []; } };
    var btn = { dataset: { act: act, id: id }, closest: function () { return li; } };
    return handlers['entry-list:click']({ target: { closest: function (sel) { return sel === '[data-act]' ? btn : li; } } });
  }
  return { win: win, html: function () { return els['entry-list'].innerHTML; }, click: click, alerts: alerts, updates: updates };
}
var inp = function (f, v) { return { dataset: { f: f }, value: v }; };
function mkState(subjects, row) {
  return { month: '2030-02', rows: [Object.assign({ id: '2030-02-001', date: '2030-02-10', kind: '支出', subject: '瓦斯', name: '桶裝', amount: 100, hasInvoice: false, net: 100, tax: 0, seq: 1, status: '正常', createdAt: 't', voidReason: '' }, row || {})],
    settings: { expenseSubjects: subjects, incomeSubjects: ['回收收入'] } };
}

// 1. 科目還在清單：行為不變（原科目被選取、沒有「已停用」）
var s1 = load(mkState(['水電', '瓦斯', '雜支']));
s1.win.ViewList.render(); s1.click('edit', '2030-02-001');
var h1 = s1.html();
eq('科目在清單：原科目選取', /<option value="瓦斯" selected>瓦斯<\/option>/.test(h1), true);
eq('科目在清單：沒有已停用標示', h1.indexOf('已停用') < 0, true);

// 2. 科目被會計刪掉：補一個選取中的原科目選項（標示已停用），不再讓下拉落到第一個
var s2 = load(mkState(['水電', '雜支']));
s2.win.ViewList.render(); s2.click('edit', '2030-02-001');
var h2 = s2.html();
eq('已刪科目：有原科目選項且被選取、值是原科目名', /<option value="瓦斯" selected>瓦斯（此科目已停用）<\/option>/.test(h2), true);
var subjSel = h2.slice(h2.indexOf('data-f="subject"'), h2.indexOf('</select>', h2.indexOf('data-f="subject"')));
eq('已刪科目：科目下拉只有一個選取項', (subjSel.match(/ selected/g) || []).length, 1);
eq('已刪科目：原科目選項排在最前面（就算沒選取，瀏覽器預設也是它）', h2.indexOf('瓦斯（此科目已停用）') < h2.indexOf('>水電<'), true);
eq('已刪科目：清單裡其他科目仍可選', /<option value="水電">水電<\/option>/.test(h2) && /<option value="雜支">雜支<\/option>/.test(h2), true);

// 3. 日期欄限制在這筆帳所在的月份（2 月、非閏年 → 28 日）
eq('日期欄 min／max＝同月第一天／最後一天', /type="date" data-f="date" value="2030-02-10" min="2030-02-01" max="2030-02-28"/.test(h2), true);
var s3 = load(mkState(['瓦斯'], { date: '2032-02-29' })); s3.win.ViewList.render(); s3.click('edit', '2030-02-001');
eq('閏年 2 月 max＝29 日', /min="2032-02-01" max="2032-02-29"/.test(s3.html()), true);
var s4 = load(mkState(['瓦斯'], { date: '2030-12-05' })); s4.win.ViewList.render(); s4.click('edit', '2030-02-001');
eq('12 月 max＝31 日', /min="2030-12-01" max="2030-12-31"/.test(s4.html()), true);

// 4. 儲存：沿用原科目（表單送回的就是選取中的原科目名）→ 送出的 patch 科目不變
var s5 = load(mkState(['水電', '雜支']));
s5.win.ViewList.render(); s5.click('edit', '2030-02-001');
s5.click('save', '2030-02-001', [inp('date', '2030-02-12'), inp('subject', '瓦斯'), inp('name', '桶裝'), inp('amount', '120'), inp('hasInvoice', '0')]);
eq('儲存沿用原科目：patch.subject 仍是原科目', s5.updates.length === 1 && s5.updates[0].patch.subject, '瓦斯');
eq('儲存沿用原科目：沒有跳警告', s5.alerts.length, 0);

// 5. 儲存時把日期改到別的月份：前端先擋（不送出），講明白怎麼做
var s6 = load(mkState(['瓦斯']));
s6.win.ViewList.render(); s6.click('edit', '2030-02-001');
s6.click('save', '2030-02-001', [inp('date', '2030-03-01'), inp('subject', '瓦斯'), inp('name', '桶裝'), inp('amount', '120'), inp('hasInvoice', '0')]);
eq('跨月儲存：不送出', s6.updates.length, 0);
eq('跨月儲存：跳出說明（含「作廢」）', s6.alerts.length === 1 && /別的月份/.test(s6.alerts[0]) && /作廢/.test(s6.alerts[0]), true);

// 6. 科目名稱有特殊字元時選項要跳脫
var s7 = load(mkState(['a"b<c'], { subject: 'x"y<z' })); s7.win.ViewList.render(); s7.click('edit', '2030-02-001');
eq('特殊字元科目跳脫', s7.html().indexOf('x&quot;y&lt;z（此科目已停用）') > 0 && s7.html().indexOf('<z') < 0, true);

if (fail) { console.log(fails.join('\n')); console.log('\nlistEdit：通過 ' + pass + '，失敗 ' + fail); process.exit(1); }
console.log('listEdit：' + pass + ' 項全過');
