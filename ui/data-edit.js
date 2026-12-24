// @ts-check
/**
 * Oracle SQL 工具：單一資料表的資料編輯（新增、修改、刪除資料列）。
 * 變更先留在畫面上，按「儲存變更」後由後端組成完整的 INSERT / UPDATE / DELETE（以 ROWID 指定資料列），預覽確認後才執行。
 * 編輯中的資料是 ui.results 裡 kind = 'edit' 的一個分頁，跟著連線的工作區保存。
 * 在 app.js 之前載入（只宣告函式與事件），執行時與 app.js 共用 ui、setFoot、msgOf 等。
 */

/** @typedef {{ name: string, type: string, editable: boolean, pk?: boolean, nullable?: boolean, generated?: boolean }} EditColumn */
/** @typedef {{ rowid: string, values: any[], edits: Record<string, string | null>, deleted: boolean }} EditRow */
/** @typedef {{ values: Record<string, string | null> }} NewRow */
/**
 * @typedef {{ ok: true, kind: 'edit', table: string, alias: string, tail: string, binds: any, columns: EditColumn[],
 *   rows: EditRow[], inserts: NewRow[], truncated: boolean, ms: number }} EditState
 */

/** @param {any} r */
const editDirty = (r) => !!r && r.kind === 'edit' && (r.inserts.length > 0 || r.rows.some((/** @type {EditRow} */ x) => x.deleted || Object.keys(x.edits).length > 0));
/** @param {EditState} r */
const editCount = (r) => r.inserts.length + r.rows.filter((x) => x.deleted || Object.keys(x.edits).length).length;

/** @param {string} action */
async function confirmDiscard(action) {
  const r = await td.dialog.message({ type: 'warning', message: '有尚未儲存的資料變更', detail: `${action}會放棄這些變更。`, buttons: ['放棄變更', '取消'], defaultId: 1, cancelId: 1 });
  return r.response === 0;
}

/**
 * 查詢可編輯的資料；條件有 :參數時先詢問。取消時回傳 null。
 * @param {string} sid @param {{ table: string, alias: string, tail: string, binds: any }} q
 * @returns {Promise<EditState | null>}
 */
async function fetchEdit(sid, q) {
  let r = await td.invoke('editLoad', { sid, ...q });
  if (r.needBinds) {
    const binds = await askBinds(r.needBinds);
    if (!binds) return null;
    r = await td.invoke('editLoad', { sid, ...q, binds });
  }
  return {
    ok: true, kind: 'edit', table: q.table, alias: q.alias, tail: q.tail, binds: r.binds, columns: r.columns, truncated: r.truncated, ms: r.ms,
    rows: r.rows.map((/** @type {any} */ x) => ({ ...x, edits: {}, deleted: false })), inserts: [],
  };
}

/** 連線目前的結果清單（查詢期間可能已切到別的連線） @param {string} sid @returns {{ results: any[], active: number } | undefined} */
const resultsOf = (sid) => (sid === ui.activeSid ? ui : workspaces.get(sid));

/** 開啟編輯分頁 @param {{ table: string, alias: string, tail: string, binds: any }} q */
async function openEdit(q) {
  const sid = ui.activeSid;
  if (!sid) return;
  if (ui.results.some(editDirty) && !(await confirmDiscard('編輯另一份資料'))) return;
  try {
    const state = await fetchEdit(sid, q);
    const w = resultsOf(sid);
    if (!state || !w) return;
    w.results = [...w.results.filter((x) => x.kind !== 'edit'), state];
    w.active = w.results.length - 1;
    if (sid === ui.activeSid) { renderResults(); setFoot('點擊儲存格修改；按「儲存變更」後才會寫入資料庫'); }
  } catch (err) { td.dialog.message({ type: 'error', message: `無法編輯 ${q.table}`, detail: msgOf(err) }); }
}

/** 重新查詢，取代目前的編輯內容 @param {string} sid @param {EditState} r @param {string} [tail] */
async function reloadEdit(sid, r, tail = r.tail) {
  // 條件沒變時沿用原本的參數值
  const state = await fetchEdit(sid, { table: r.table, alias: r.alias, tail, binds: tail === r.tail ? r.binds : null });
  if (!state) return;
  const w = resultsOf(sid);
  const at = w ? w.results.indexOf(r) : -1;
  if (!w || at < 0) return;
  w.results[at] = state;
  if (sid === ui.activeSid && ui.active === at) renderResults();
}

/** 回滾後，畫面上已載入的資料可能不存在了 */
async function reloadAfterRollback() {
  const sid = ui.activeSid;
  const r = ui.results.find((x) => x.kind === 'edit');
  if (!sid || !r) return;
  if (editDirty(r)) { td.toast('已回滾；編輯中的資料可能已經改變，建議重新查詢', 'warn'); return; }
  await reloadEdit(sid, r);
}

/* ───────── 畫面 ───────── */

/** 儲存格目前的值 @param {any} row @param {EditColumn} c @param {number} ci */
const cellValue = (row, c, ci) => {
  if (!row.rowid) return c.name in row.values ? row.values[c.name] : undefined;
  return c.name in row.edits ? row.edits[c.name] : row.values[ci];
};

/** @param {EditColumn} c @param {number} ci @param {any} row */
function editCellHtml(c, ci, row) {
  const v = cellValue(row, c, ci);
  const isNew = !row.rowid;
  const cls = [c.editable ? 'ed' : 'ro'];
  if (!isNew && c.name in row.edits) cls.push('changed');
  let text;
  if (v === undefined) { cls.push('null'); text = c.generated ? '自動' : c.editable ? '預設' : ''; } else if (v === null) { cls.push('null'); text = 'NULL'; } else {
    if (typeof v === 'number' || c.type === 'NUMBER') cls.push('num');
    text = td.escape(v);
  }
  return `<td class="${cls.join(' ')}" data-c="${ci}" title="${v == null ? '' : td.escape(v)}">${text}</td>`;
}

/** @param {EditState} r @param {any} row @param {string} key n0、n1…（新增）或 0、1…（既有） @param {string | number} no */
function editRowHtml(r, row, key, no) {
  const act = row.rowid
    ? (row.deleted ? '<button class="ghost" data-act="restore" title="取消刪除">復原</button>' : `<button class="ghost" data-act="delete" title="刪除這一列">刪除</button>`)
    : '<button class="ghost" data-act="drop" title="移除這個新增的列">移除</button>';
  return `<tr class="${row.rowid ? (row.deleted ? 'del' : '') : 'new'}" data-r="${key}"><td class="rn">${no}</td><td class="act">${act}</td>${r.columns.map((c, ci) => editCellHtml(c, ci, row)).join('')}</tr>`;
}

/** @param {EditState} r */
function renderEdit(r) {
  const head = `<tr><th>#</th><th></th>${r.columns.map((c) => `<th title="${c.editable ? '' : '這個欄位不能編輯'}">${c.pk ? '🔑 ' : ''}${td.escape(c.name)}${c.nullable === false ? '<span class="err">*</span>' : ''}<span class="t">${td.escape(c.type)}</span></th>`).join('')}</tr>`;
  const body = r.inserts.map((x, i) => editRowHtml(r, x, `n${i}`, '＋')).join('') + r.rows.map((x, i) => editRowHtml(r, x, String(i), i + 1)).join('');
  $('#pane').innerHTML = `<div class="editBar">
      <code>SELECT * FROM ${td.escape(r.table)}${r.alias ? ` ${td.escape(r.alias)}` : ''}</code>
      <textarea id="edTail" rows="${Math.min(4, r.tail.split('\n').length)}" placeholder="WHERE … ORDER BY …" title="Enter 查詢、Shift + Enter 換行" spellcheck="false" aria-label="查詢條件">${td.escape(r.tail)}</textarea>
      <button class="secondary" id="edReload">重新查詢</button></div>
    <div class="editBar" style="padding-top:0"><button class="secondary" id="edAdd">＋ 新增一列</button>
      <button id="edSave"></button><button class="ghost" id="edReset">還原變更</button>
      <span class="muted">${r.rows.length} 列${r.truncated ? '（已達列數上限，請用條件縮小範圍）' : ''}</span>
      <span class="spacer" style="flex:1"></span><button class="ghost" id="edClose">結束編輯</button></div>
    <table class="grid edit"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  updateEditBar(r);

  const tailInput = /** @type {HTMLTextAreaElement} */ ($('#edTail'));
  const reload = async () => {
    if (editDirty(r) && !(await confirmDiscard('重新查詢'))) return;
    const sid = ui.activeSid;
    if (!sid) return;
    try {
      await reloadEdit(sid, r, tailInput.value.trim());
    } catch (err) { td.dialog.message({ type: 'error', message: '查詢失敗', detail: msgOf(err) }); }
  };
  $('#edReload').onclick = reload;
  tailInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); reload(); } });
  $('#edAdd').onclick = () => {
    r.inserts.push({ values: {} });
    const i = r.inserts.length - 1;
    const ref = i ? $(`#pane tr[data-r="n${i - 1}"]`).nextSibling : $('#pane table.edit tbody').firstChild;
    const t = document.createElement('tbody');
    t.innerHTML = editRowHtml(r, r.inserts[i], `n${i}`, '＋');
    const tr = /** @type {HTMLElement} */ (t.firstElementChild);
    $('#pane table.edit tbody').insertBefore(tr, ref);
    updateEditBar(r);
    const first = tr.querySelector('td.ed');
    if (first instanceof HTMLElement) startCellEdit(r, first);
  };
  $('#edReset').onclick = () => {
    r.inserts = [];
    for (const x of r.rows) { x.edits = {}; x.deleted = false; }
    renderResults();
  };
  $('#edClose').onclick = async () => {
    if (editDirty(r) && !(await confirmDiscard('結束編輯'))) return;
    ui.results = ui.results.filter((x) => x !== r);
    ui.active = Math.max(0, ui.results.length - 1);
    if (ui.results.length) renderResults(); else showEmpty();
  };
  $('#edSave').onclick = () => saveEdit(r);
  $('#pane table.edit').addEventListener('click', (e) => {
    const target = /** @type {HTMLElement} */ (e.target);
    const b = target.closest('button[data-act]');
    if (b instanceof HTMLElement) { rowAction(r, b); return; }
    const cell = target.closest('td.ed');
    if (cell instanceof HTMLElement) startCellEdit(r, cell);
  });
}

/** @param {EditState} r */
function updateEditBar(r) {
  const n = editCount(r);
  btn('#edSave').textContent = n ? `儲存變更（${n}）…` : '儲存變更…';
  btn('#edSave').disabled = !n;
  btn('#edReset').disabled = !n;
  $('#tabs').innerHTML = resultTabs(ui.active);
}

/** @param {EditState} r @param {string} key @returns {any} */
const editRowOf = (r, key) => (key.startsWith('n') ? r.inserts[Number(key.slice(1))] : r.rows[Number(key)]);

/** @param {EditState} r @param {HTMLElement} b */
function rowAction(r, b) {
  const tr = /** @type {HTMLElement} */ (b.closest('tr'));
  const key = String(tr.dataset.r);
  if (b.dataset.act === 'drop') {
    r.inserts.splice(Number(key.slice(1)), 1);
    renderResults();
    return;
  }
  const row = editRowOf(r, key);
  row.deleted = b.dataset.act === 'delete';
  tr.outerHTML = editRowHtml(r, row, key, Number(key) + 1);
  updateEditBar(r);
}

/**
 * 儲存格輸入：Enter 確定、Shift + Enter 換行、Tab 下一欄、Esc 取消；清空 = NULL（新增的列則是使用預設值）
 * @param {EditState} r @param {HTMLElement} cell
 */
function startCellEdit(r, cell) {
  if (cell.classList.contains('editing')) return;
  const tr = /** @type {HTMLElement} */ (cell.closest('tr'));
  const key = String(tr.dataset.r);
  const row = editRowOf(r, key);
  if (!row || row.deleted) return;
  const ci = Number(cell.dataset.c);
  const c = r.columns[ci];
  const before = cellValue(row, c, ci);
  const text = before == null ? '' : String(before);
  const input = document.createElement('textarea');
  input.value = text;
  input.rows = Math.min(8, text.split('\n').length);
  input.placeholder = /^DATE|^TIMESTAMP/.test(c.type) ? 'YYYY-MM-DD HH:MM:SS' : c.type === 'RAW' ? '十六進位' : '';
  cell.classList.add('editing');
  cell.replaceChildren(input);
  input.focus();
  input.select();

  let done = false;
  /** @param {boolean} keep @returns {HTMLElement} 重畫後的儲存格 */
  const finish = (keep) => {
    if (done) return cell;
    done = true;
    // textarea 會把 \r\n 換成 \n：只有換行不同時視為沒有修改
    if (keep && input.value !== text.replace(/\r\n?/g, '\n')) {
      const typed = text.includes('\r\n') ? input.value.replace(/\n/g, '\r\n') : input.value; // 保留原本的換行格式
      const v = typed === '' ? null : typed;
      if (!row.rowid) {
        if (v === null) delete row.values[c.name]; else row.values[c.name] = v;
      } else {
        const orig = row.values[ci];
        if (v === orig || (v !== null && orig !== null && v === String(orig))) delete row.edits[c.name]; else row.edits[c.name] = v;
      }
    }
    const t = document.createElement('tr');
    t.innerHTML = editCellHtml(c, ci, row);
    const next = /** @type {HTMLElement} */ (t.firstElementChild);
    if (cell.isConnected) { cell.replaceWith(next); updateEditBar(r); }
    return next;
  };
  input.addEventListener('blur', () => finish(true));
  // 先啟用：輸入後直接按「儲存變更」時，按下的當下按鈕就要能用
  input.addEventListener('input', () => { btn('#edSave').disabled = false; });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return; // 輸入法選字中的 Enter
    if (e.key === 'Escape') { e.preventDefault(); finish(false); } else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(true); } else if (e.key === 'Tab') {
      e.preventDefault();
      const next = finish(true);
      const cells = /** @type {HTMLElement[]} */ ([...(next.parentElement || tr).querySelectorAll('td.ed')]);
      const to = cells[cells.indexOf(next) + (e.shiftKey ? -1 : 1)];
      if (to) startCellEdit(r, to);
    }
  });
}

/* ───────── 儲存 ───────── */

/** @type {{ sid: string, state: EditState, changes: any, sql: string } | null} 等待確認的變更 */
let edPending = null;
/** 正在寫入：對話框保持開啟，「取消」改為「停止」（例如資料列被別人鎖住時） */
let edBusy = false;

/** 依執行狀態更新對話框的按鈕（連線狀態改變時由 app.js 呼叫） */
function updateEditDialog() {
  const b = btn('#edCancel');
  b.textContent = edBusy ? stopLabel(edPending && edPending.sid) : '取消';
  b.disabled = edBusy && !ui.state.sessions.some((x) => x.id === edPending?.sid && x.running);
}

/** @param {EditState} r */
async function saveEdit(r) {
  const sid = ui.activeSid;
  if (!sid) return;
  const changes = {
    deletes: r.rows.filter((x) => x.deleted).map((x) => x.rowid),
    updates: r.rows.filter((x) => !x.deleted && Object.keys(x.edits).length).map((x) => ({ rowid: x.rowid, values: x.edits })),
    inserts: r.inserts.map((x) => ({ values: x.values })),
  };
  try {
    const list = await td.invoke('editPreview', { sid, table: r.table, changes });
    if (sid !== ui.activeSid) return;
    const n = (/** @type {string} */ k) => list.filter((/** @type {any} */ x) => x.kind === k).length;
    edPending = { sid, state: r, changes, sql: `${list.map((/** @type {any} */ x) => `${x.sql};`).join('\n')}\n` };
    $('#edSummary').textContent = `刪除 ${n('delete')} 列、更新 ${n('update')} 列、新增 ${n('insert')} 列。${ui.state.autoCommit ? '執行後會自動提交，無法回滾。' : '執行後還需要按 Commit 才會提交。'}`;
    /** @type {HTMLTextAreaElement} */ ($('#edSql')).value = previewSql(edPending.sql);
    /** @type {HTMLDialogElement} */ ($('#edDlg')).showModal();
    $('#edCancel').focus();
  } catch (err) { td.dialog.message({ type: 'error', message: '無法組成指令', detail: msgOf(err) }); }
}

document.getElementById('edDlg')?.addEventListener('close', () => { edPending = null; });
/** @type {any} */ (document.getElementById('edCancel')).onclick = () => { if (edBusy) stopSession(edPending && edPending.sid); else /** @type {HTMLDialogElement} */ ($('#edDlg')).close(); };
document.getElementById('edDlg')?.addEventListener('cancel', (e) => { if (edBusy) e.preventDefault(); }); // 寫入期間 Esc 不關閉
/** @type {any} */ (document.getElementById('edCopy')).onclick = async () => {
  if (!edPending) return;
  const ok = await copyText(edPending.sql);
  td.toast(ok ? '已複製 SQL' : '無法複製到剪貼簿', ok ? 'success' : 'error');
};
/** @type {any} */ (document.getElementById('edRun')).onclick = async () => {
  if (!edPending) return;
  const { sid, state, changes } = edPending;
  // 執行期間對話框保持開啟，避免畫面上的資料又被修改
  btn('#edRun').disabled = true;
  edBusy = true;
  updateEditDialog();
  let res;
  try {
    res = await td.invoke('editApply', { sid, table: state.table, changes });
  } catch (err) {
    td.dialog.message({ type: 'error', message: '儲存失敗', detail: msgOf(err) });
    return;
  } finally {
    btn('#edRun').disabled = false;
    edBusy = false;
    updateEditDialog();
    /** @type {HTMLDialogElement} */ ($('#edDlg')).close();
  }
  applyState(res.state);
  // 已寫入：清掉變更再重新查詢，重新查詢失敗也不會重複送出
  state.inserts = [];
  for (const x of state.rows) { x.edits = {}; x.deleted = false; }
  try { await reloadEdit(sid, state); } catch (err) { td.toast(`已寫入，但重新查詢失敗：${msgOf(err)}`, 'warn'); if (sid === ui.activeSid) renderResults(); }
  if (sid === ui.activeSid) setFoot(`已執行 ${res.count} 個指令${res.committed ? '，並已提交' : '，尚未提交（按 Commit 提交、Rollback 回復）'}`);
};
