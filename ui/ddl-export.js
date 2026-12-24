// @ts-check
/**
 * Oracle SQL 工具：逆向工程，由資料庫物件產生 CREATE 指令（DDL）。
 * 在 app.js 之前載入（只宣告函式與事件），執行時與 app.js 共用 ui、schemaSel、editor、msgOf、insertSql，
 * 以及 sql-export.js 的 copyText、previewSql。
 */

const dx = {
  /** @type {{ type: string, name: string, on: boolean }[]} */ objects: [],
  /** @type {Set<string>} 顯示的類型 */ types: new Set(),
  sid: '', owner: '', sql: '', busy: false,
  /** 對話框每開啟一次加一；較早的回應直接丟棄 */ ticket: 0,
};
const dxEl = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
/** @type {Record<string, string>} */
const DX_LABEL = {
  TABLE: '資料表', VIEW: '檢視表', 'MATERIALIZED VIEW': '物化檢視表', SEQUENCE: '序號', SYNONYM: '同義詞', TYPE: '型別',
  FUNCTION: '函式', PROCEDURE: '程序', PACKAGE: '套件', TRIGGER: '觸發程序',
};

/** @param {{ type: string, name: string } | null} only 只產生這一個物件；null = 列出整個 schema 供選擇 */
async function openDdl(only) {
  const sid = ui.activeSid;
  if (!sid) return;
  if (dx.busy) { window.tooldock.toast('上一次的產生還在停止中，請稍後再試', 'warn'); return; }
  const ticket = ++dx.ticket;
  Object.assign(dx, { sid, owner: schemaSel.value, objects: [], types: new Set() });
  dxEl('dxSchema').textContent = dx.owner;
  dxEl('dxFilter').value = '';
  dxShow('', '', '載入物件…');
  dxRender();
  dxEl('dxDlg').showModal();
  try {
    const list = await window.tooldock.invoke('ddlObjects', { sid, owner: dx.owner });
    if (ticket !== dx.ticket) return;
    dx.objects = list.map((/** @type {any} */ o) => ({ ...o, on: !only || (o.name === only.name && (o.type === only.type || (only.type === 'TABLE' && o.type === 'MATERIALIZED VIEW'))) }));
    dx.types = new Set(dx.objects.map((o) => o.type));
    if (only) dxEl('dxFilter').value = only.name;
    dxShow('', '', '');
    dxRender();
    if (only && dx.objects.some((o) => o.on)) await dxGenerate();
  } catch (err) { if (ticket === dx.ticket) dxShow('', msgOf(err), ''); }
}

const dxVisible = () => {
  const q = dxEl('dxFilter').value.trim().toUpperCase();
  return dx.objects.filter((o) => dx.types.has(o.type) && (!q || o.name.toUpperCase().includes(q)));
};
/** 要產生的物件：已勾選，而且類型沒有被取消（名稱篩選只影響顯示） */
const dxPicked = () => dx.objects.filter((o) => o.on && dx.types.has(o.type));

function dxRender() {
  const esc = window.tooldock.escape;
  const all = [...new Set(dx.objects.map((o) => o.type))];
  dxEl('dxTypes').innerHTML = all.map((t) => `<label><input type="checkbox" data-type="${esc(t)}" ${dx.types.has(t) ? 'checked' : ''}>${DX_LABEL[t] || esc(t)}（${dx.objects.filter((o) => o.type === t).length}）</label>`).join('');
  dxRenderList();
}

function dxRenderList() {
  const esc = window.tooldock.escape;
  const list = dxVisible();
  dxEl('dxList').innerHTML = list.length
    ? list.map((o) => `<label><input type="checkbox" data-i="${dx.objects.indexOf(o)}" ${o.on ? 'checked' : ''}>${esc(o.name)}<span class="t">${DX_LABEL[o.type] || esc(o.type)}</span></label>`).join('')
    : `<div class="sideEmpty">${dx.objects.length ? '沒有符合的項目' : ''}</div>`;
  dxButtons();
}

function dxButtons() {
  const n = dxPicked().length;
  dxEl('dxRun').textContent = dx.busy ? stopLabel(dx.sid) : `產生（${n}）`;
  dxEl('dxRun').disabled = !dx.busy && !n;
  for (const id of ['dxCopy', 'dxInsert', 'dxSave']) dxEl(id).disabled = dx.busy || !dx.sql;
}

/** @param {string} sql @param {string} warn @param {string} status */
function dxShow(sql, warn, status) {
  dx.sql = sql;
  dxEl('dxOut').value = previewSql(sql);
  dxEl('dxWarn').textContent = warn;
  dxEl('dxStatus').textContent = status;
  dxButtons();
}

async function dxGenerate() {
  const { ticket } = dx;
  const objects = dxPicked().map(({ type, name }) => ({ type, name }));
  const options = { related: dxEl('dxRelated').checked, grants: dxEl('dxGrants').checked, schema: dxEl('dxWithSchema').checked, storage: dxEl('dxStorage').checked };
  dx.busy = true;
  dxShow('', '', '產生中…（第一次可能需要十幾秒）');
  /** @type {[string, string, string]} */
  let shown = ['', '', ''];
  try {
    const r = await window.tooldock.invoke('generateDdl', { sid: dx.sid, owner: dx.owner, objects, options });
    shown = [r.sql, r.failed.map((/** @type {any} */ f) => `⚠ ${f.type} ${f.name}：${f.error}`).join('\n'), `${r.count} 個指令${r.failed.length ? `，${r.failed.length} 項失敗` : ''}`];
  } catch (err) { shown = ['', msgOf(err), '']; }
  dx.busy = false;
  if (ticket === dx.ticket) dxShow(...shown);
}

/** 關閉對話框時要求停止；資料庫沒有回應時，可以用工具列的「強制中斷」 */
function dxStop() { if (dx.busy) window.tooldock.invoke('cancel', dx.sid).catch(() => {}); }

window.tooldock.on('ddlProgress', (/** @type {any} */ p) => {
  if (dx.busy && p.sid === dx.sid) dxEl('dxStatus').textContent = `產生中… ${p.done} / ${p.total}`;
});
dxEl('dxTypes').addEventListener('change', (/** @type {Event} */ e) => {
  const box = /** @type {HTMLInputElement} */ (e.target);
  if (box.checked) dx.types.add(String(box.dataset.type)); else dx.types.delete(String(box.dataset.type));
  dxRenderList();
});
dxEl('dxList').addEventListener('change', (/** @type {Event} */ e) => {
  const box = /** @type {HTMLInputElement} */ (e.target);
  dx.objects[Number(box.dataset.i)].on = box.checked;
  dxButtons();
});
dxEl('dxFilter').addEventListener('input', dxRenderList);
dxEl('dxAll').onclick = () => { for (const o of dxVisible()) o.on = true; dxRenderList(); };
dxEl('dxNone').onclick = () => { for (const o of dxVisible()) o.on = false; dxRenderList(); };
dxEl('dxRun').onclick = () => { if (dx.busy) stopSession(dx.sid); else dxGenerate(); };
dxEl('dxClose').onclick = () => dxEl('dxDlg').close();
dxEl('dxDlg').addEventListener('close', () => { dx.ticket++; dxStop(); });
dxEl('dxCopy').onclick = async () => {
  const ok = await copyText(dx.sql);
  window.tooldock.toast(ok ? '已複製 DDL' : '無法複製到剪貼簿', ok ? 'success' : 'error');
};
dxEl('dxInsert').onclick = () => {
  const { sql } = dx;
  dxEl('dxDlg').close();
  editor.setSelectionRange(editor.selectionEnd, editor.selectionEnd);
  insertSql(sql.trimEnd());
  editor.focus();
};
dxEl('dxSave').onclick = async () => {
  const one = dxPicked();
  try {
    const file = await window.tooldock.invoke('saveSqlFile', { sql: dx.sql, name: one.length === 1 ? one[0].name : `${dx.owner}-ddl` });
    if (file) window.tooldock.toast(`已儲存 ${file}`, 'success');
  } catch (err) { window.tooldock.toast(msgOf(err), 'error'); }
};
