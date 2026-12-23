/* 「送出中＋秒數」：所有非同步按鈕都要包這一層（2026-09-08 Eason 指定）
 *
 * 為什麼要顯示秒數：店裡網路時快時慢，沒有回饋的話店長會以為沒按到而連按，
 * 一連按就會記成兩筆帳。看得到秒數在跑，人就會等。
 *
 * 用法：Busy.run(button, function () { return Api.create(...); })
 *       按鈕上加 data-busy="產生中" 可換掉預設的「送出中」字樣。
 */
(function () {
  'use strict';

  var TICK_MS = 100;
  var DONE_HOLD_MS = 1200;

  var MESSAGES = {
    AUTH_FAIL: '通行碼不對',
    LOCKED: '這個月已經結帳鎖定，不能再新增或修改',
    NOT_FOUND: '找不到這筆資料，請重新整理',
    BAD_INPUT: '有欄位沒填、金額不對，或這筆已作廢、日期不在同一個月',
    /* 2026-09-25 改掉原本那句「這次沒送出去，請再按一次」——它是錯的，而且害人重記。
       逾時只代表瀏覽器不等了，後端照樣會跑完並寫進試算表（2026-09-24 就這樣記出
       三組重複帳）。記帳這條路現在會自己去查一次，查完才會用下面那兩句其中之一；
       這句是給其他還沒有查詢退路的動作用的，所以措辭保守。 */
    TIMEOUT: '等太久了，這次可能沒送出去。請先到清單確認，不要直接再按一次。',
    NOT_SAVED: '已經確認這筆沒有送出去，請再按一次。',
    TIMEOUT_UNSURE: '等太久了，而且現在連不上後端，無法確認這筆有沒有記進去。'
                  + '請稍後到清單看一下再決定要不要重記。',
    SERVER_ERROR: '後端出錯了，請再試一次',
    AUTH_LOCKED: '通行碼錯太多次，已暫時鎖住，請 10 分鐘後再試',
    READONLY: '系統維護中，暫時只能查不能記，請稍後再試',
    TOO_LARGE: '照片太大了，請重拍一張或換小一點的照片',
    MOVED_TO_STORE_OPS: '現金帳已搬進門市營運系統，請改用門市營運系統登入',
    MOVED_TO_DZY: '會計功能已搬到管理系統 → 財務部門 → 收支管理',
    LOCKED_BY_ACCT: '這個月是會計鎖的，請找會計解鎖',
    MOVED: '系統已更新，請把 app 完全關掉再重新打開',
    PHOTO_FAIL: '帳已經記下了，但照片沒上傳成功',
    BAD_RESPONSE: '後端沒有回正常資料（通常是授權掉了或後端出錯），請告知資訊部'
  };

  function messageOf(err) {
    var code = (err && err.message) || 'SERVER_ERROR';
    var text = MESSAGES[code] || ('出錯了：' + code);
    // 後端回了非預期內容時，把它帶出來——不然畫面上只剩一句看不懂的瀏覽器錯誤，
    // 遠端支援時等於什麼線索都沒有（2026-09-09 的教訓）
    if (err && err.detail) {
      text += '\n\n[診斷] HTTP ' + (err.status || '?') + '　後端回的是：' + err.detail;
    }
    return text;
  }

  function run(btn, task, opts) {
    opts = opts || {};
    if (!btn || btn.disabled) return Promise.resolve();

    var original = btn.textContent;
    var label = btn.getAttribute('data-busy') || '送出中';
    var started = Date.now();
    var timer = null;

    function paint() {
      var secs = ((Date.now() - started) / 1000).toFixed(1);
      // 自動重送第二趟時要說出來，不然秒數一路跑到 30 幾，店長會以為是當掉了
      var tag = (window.Api && window.Api.retrying) ? '（重試中）' : '';
      btn.textContent = label + ' ' + secs + ' 秒' + tag;
    }

    btn.disabled = true;
    btn.classList.add('is-busy');
    paint();
    timer = setInterval(paint, TICK_MS);

    function stop() {
      clearInterval(timer);
      btn.classList.remove('is-busy');
    }
    function restore() {
      btn.textContent = original;
      btn.disabled = false;
    }

    return Promise.resolve()
      .then(task)
      .then(function (result) {
        stop();
        btn.textContent = opts.doneText || '已完成 ✓';
        btn.classList.add('is-done');
        setTimeout(function () {
          btn.classList.remove('is-done');
          restore();
        }, DONE_HOLD_MS);
        return result;
      })
      .catch(function (err) {
        stop();
        restore();
        // 失敗一律讓按鈕可以再按，但絕不自動重送——重送會記成兩筆
        if (typeof opts.onError === 'function') opts.onError(messageOf(err), err);
        else window.alert(messageOf(err));
        throw err;
      });
  }

  window.Busy = { run: run, messageOf: messageOf };
})();
