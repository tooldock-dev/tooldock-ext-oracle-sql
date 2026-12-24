// @ts-check
/**
 * Oracle SQL 工具：查詢結果轉成 SELECT / INSERT / DELETE 指令。
 * 在 app.js 之前載入（只宣告函式與事件），執行時與 app.js 共用 ui、editor、setFoot、msgOf、insertSql。
 */

/** @typedef {{ pk: boolean, insertable: boolean, use: boolean, comparable: boolean, key: boolean }} ExportColumn */
const sx = {
  /** @type {any} */ result: null,
  /** @type {ExportColumn[]} */ cols: [],
  found: false,
  keyKind: 'all',
  sql: '',
  /** 只採用最後一次請求的回應 */ ticket: 0,
  /** 欄位載入中：載入完成後會依當時的選擇產生，期間不另外產生 */ loading: false,
  /** @type {any} */ timer: 0,
};
const sxEl = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
const sxKind = () => /** @type {HTMLInputElement} */ (document.querySelector('input[name=sxKind]:checked')).value;

/** 複製到剪貼簿；沒有剪貼簿權限時改用選取複製 @param {string} text */
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* 改用下面的方式 */ }
  const t = document.createElement('textarea');
  t.value = text;
  t.style.cssText = 'position:fixed;opacity:0';
  // 有對話框開啟時，對話框以外的元素不能取得焦點
  (document.querySelector('dialog[open]') || document.body).appendChild(t);
  t.select();
  const ok = document.execCommand('copy');
  t.remove();
  return ok;
}

/** 太長的內容只顯示前面一部分（複製與存檔仍是完整的） @param {string} sql */
function previewSql(sql) {
  const max = 200000;
  return sql.length > max ? `${sql.slice(0, max)}\n-- …預覽只顯示前面一部分，複製、插入與存檔都是完整內容` : sql;
}

/** @param {any} result 查詢結果 */
async function openSqlExport(result) {
  if (!result.rows.length) { window.tooldock.toast('查詢結果沒有資料', 'warn'); return; }
  sx.result = result;
  sxEl('sxTable').value = result.tableGuess || '';
  sxEl('sxDlg').showModal();
  await sxLoadColumns();
}

async function sxLoadColumns() {
  const ticket = ++sx.ticket;
  sx.loading = true;
  const { columns } = sx.result;
  try {
    const r = await window.tooldock.invoke('sqlExportInfo', { sid: ui.activeSid, table: sxEl('sxTable').value, columns });
    if (ticket !== sx.ticket) return;
    Object.assign(sx, { loading: false, cols: r.columns, found: r.found, keyKind: r.keyKind });
    sxRenderColumns();
    await sxGenerate();
  } catch (err) { if (ticket === sx.ticket) { sx.loading = false; sxShow('', msgOf(err), ''); } }
}

function sxRenderColumns() {
  const insert = sxKind() === 'insert';
  sxEl('sxHint').textContent = insert
    ? `要寫入的欄位${sx.found ? '（自動產生的欄位預設不選）' : ''}`
    : `WHERE 條件的欄位：${{ pk: '預設為主鍵', rowid: '預設為 ROWID', all: '找不到主鍵，預設使用全部可比較的欄位' }[sx.keyKind]}`;
  sxEl('sxCols').innerHTML = sx.result.columns.map((/** @type {any} */ c, /** @type {number} */ i) => {
    const x = sx.cols[i];
    const can = insert ? x.insertable : x.comparable;
    const on = can && (insert ? x.use : x.key);
    return `<label class="${can ? '' : 'off'}" title="${td.escape(`${c.name}　${c.type}${can ? '' : '　（不能使用）'}`)}"><input type="checkbox" data-i="${i}" ${on ? 'checked' : ''} ${can ? '' : 'disabled'}>${x.pk ? '🔑 ' : ''}${td.escape(c.name)}</label>`;
  }).join('');
}

/** @param {string} sql @param {string} warn @param {string} count */
function sxShow(sql, warn, count) {
  sx.sql = sql;
  sxEl('sxOut').value = previewSql(sql);
  sxEl('sxWarn').textContent = warn;
  sxEl('sxCount').textContent = count;
  for (const id of ['sxCopy', 'sxInsert', 'sxSave']) sxEl(id).disabled = !sql;
}

async function sxGenerate() {
  if (sx.loading) return;
  const ticket = ++sx.ticket;
  const kind = sxKind();
  const { columns, rows, truncated } = sx.result;
  const table = sxEl('sxTable').value;
  if (!table.trim()) { sxShow('', '請輸入資料表名稱', ''); return; }
  const pick = (/** @type {'use' | 'key'} */ f, /** @type {'insertable' | 'comparable'} */ can) => sx.cols.flatMap((c, i) => (c[can] && c[f] ? [i] : []));
  const keys = pick('key', 'comparable');
  try {
    const r = await window.tooldock.invoke('generateSql', { kind, table, columns, rows, use: pick('use', 'insertable'), keys });
    if (ticket !== sx.ticket) return;
    const warnings = [...r.warnings];
    if (truncated) warnings.push(`查詢結果已截斷，只包含前 ${rows.length} 列`);
    const pks = sx.cols.flatMap((c, i) => (c.pk ? [i] : []));
    const unique = sx.keyKind === 'pk' ? pks.every((i) => keys.includes(i)) : keys.some((i) => columns[i].name === 'ROWID');
    if (kind === 'delete' && !unique) warnings.push('條件不含完整的主鍵或 ROWID，一個指令可能會刪除多列');
    sxShow(r.sql, warnings.map((w) => `⚠ ${w}`).join('\n'), kind === 'select' ? `${rows.length} 列` : `${r.count} 個指令`);
  } catch (err) { if (ticket === sx.ticket) sxShow('', msgOf(err), ''); }
}

document.querySelectorAll('input[name=sxKind]').forEach((x) => x.addEventListener('change', () => {
  if (sx.cols.length) sxRenderColumns();
  sxGenerate();
}));
sxEl('sxTable').addEventListener('input', () => {
  sxShow('', '', '');
  sx.ticket++;
  sx.loading = true;
  clearTimeout(sx.timer);
  sx.timer = setTimeout(sxLoadColumns, 400);
});
sxEl('sxCols').addEventListener('change', (/** @type {Event} */ e) => {
  const box = /** @type {HTMLInputElement} */ (e.target);
  sx.cols[Number(box.dataset.i)][sxKind() === 'insert' ? 'use' : 'key'] = box.checked;
  sxGenerate();
});
sxEl('sxDlg').addEventListener('close', () => { clearTimeout(sx.timer); sx.ticket++; sx.loading = false; sx.result = null; sx.cols = []; sxEl('sxCols').innerHTML = ''; });
sxEl('sxClose').onclick = () => sxEl('sxDlg').close();
sxEl('sxCopy').onclick = async () => {
  const ok = await copyText(sx.sql);
  window.tooldock.toast(ok ? '已複製 SQL' : '無法複製到剪貼簿', ok ? 'success' : 'error');
};
sxEl('sxInsert').onclick = () => {
  const { sql } = sx;
  sxEl('sxDlg').close();
  editor.setSelectionRange(editor.selectionEnd, editor.selectionEnd); // 執行過的指令仍是選取狀態，插在它後面而不是取代
  insertSql(sql.trimEnd());
  editor.focus();
};
sxEl('sxSave').onclick = async () => {
  try {
    const file = await window.tooldock.invoke('saveSqlFile', { sql: sx.sql, name: `${sxEl('sxTable').value.replace(/"/g, '')}-${sxKind()}` });
    if (file) window.tooldock.toast(`已儲存 ${file}`, 'success');
  } catch (err) { window.tooldock.toast(msgOf(err), 'error'); }
};
