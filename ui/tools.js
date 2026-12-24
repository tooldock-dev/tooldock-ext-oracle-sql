// @ts-check
/**
 * Oracle SQL 工具：精靈（資料表、索引、觸發程序、檢視表）、PL/SQL 執行與偵錯、DBML、傾印。
 * 與 app.js 共用 td、$、ui、cur、msgOf、setFoot、renderResults、insertSql、loadObjects。
 */

/** @type {HTMLDialogElement} */ const toolDlg = $('#toolDlg');
/** @type {HTMLDialogElement} */ const dbgDlg = $('#dbgDlg');
const E = (/** @type {any} */ v) => td.escape(v === null || v === undefined ? '' : String(v));
/** @param {string} sel @returns {any} */
const D = (sel) => toolDlg.querySelector(sel);
/** 目前 schema 不加擁有者，其他 schema 才加 */
const specOwner = () => (schemaSel.value && schemaSel.value !== ui.currentSchema ? schemaSel.value : '');
const objectsOf = (/** @type {string[]} */ ...types) => ui.objects.filter((o) => types.includes(o.TYPE));
const TYPES = ['VARCHAR2(50)', 'VARCHAR2(200 CHAR)', 'NVARCHAR2(50)', 'CHAR(1)', 'NUMBER', 'NUMBER(10)', 'NUMBER(12,2)', 'DATE', 'TIMESTAMP(6)', 'TIMESTAMP(6) WITH TIME ZONE', 'CLOB', 'BLOB', 'RAW(16)'];

/** 目前的連線；沒有連線或執行中時提示並回傳 null */
function ready() {
  const s = cur();
  if (!s) { td.toast('請先連線', 'warn'); return null; }
  if (s.running) { td.toast('這條連線正在執行指令，請稍後再試', 'warn'); return null; }
  return s;
}

/** 把執行結果放進結果區；執行期間已切到別的連線時，放進原連線的工作區 @param {string} sid @param {any[]} results @param {string} foot */
function showResults(sid, results, foot) {
  if (sid !== ui.activeSid) {
    const w = workspaces.get(sid);
    if (w) Object.assign(w, { results: [...results, ...w.results.filter(editDirty)], active: 0, foot });
    return;
  }
  ui.results = [...results, ...ui.results.filter(editDirty)]; // 還沒儲存的資料編輯要留著
  ui.active = 0;
  renderResults();
  setFoot(foot);
}

/* ───────── 精靈共用框架：表單 → 即時預覽 SQL → 執行 ───────── */

/**
 * @param {{ title: string, kind: string, body: string, spec: () => any, init?: (refresh: () => void) => void, onFailed?: () => void }} w
 */
function openWizard(w) {
  const s = ready();
  if (!s) return;
  const sid = s.id;
  let sql = '';
  let busy = false;
  let seq = 0;
  toolDlg.innerHTML = `<h2>${E(w.title)}</h2><datalist id="typeList">${TYPES.map((t) => `<option value="${t}">`).join('')}</datalist>
    <div id="wBody">${w.body}</div>
    <div class="hint" style="margin:8px 0 4px">將執行的 SQL</div><pre class="preview" id="wSql"></pre><div id="wMsg"></div>
    <div class="wfoot"><span class="hint">DDL 會立即生效，無法用 Rollback 復原</span><span class="spacer"></span>
      <button class="secondary" id="wCancel">取消</button><button class="secondary" id="wInsert">放進編輯器</button><button id="wRun">執行</button></div>`;
  /** @param {string} cls @param {string} html */
  const message = (cls, html) => { D('#wMsg').innerHTML = html ? `<div class="xbanner ${cls}">${html}</div>` : ''; };

  const refresh = async () => {
    const n = ++seq;
    D('#wRun').disabled = true;
    D('#wInsert').disabled = true;
    try {
      const r = await td.invoke('tools.build', { kind: w.kind, spec: { owner: specOwner(), ...w.spec() } });
      if (n !== seq) return;
      sql = r.sql;
      D('#wSql').textContent = sql || '（沒有變更）';
      message('warn', r.warnings.map(E).join('<br>'));
      D('#wRun').disabled = busy || !sql;
      D('#wInsert').disabled = !sql;
    } catch (err) {
      if (n !== seq) return;
      sql = '';
      D('#wSql').textContent = '';
      message('info', E(msgOf(err)));
    }
  };
  /** @type {any} */ let timer;
  const later = () => { D('#wRun').disabled = true; clearTimeout(timer); timer = setTimeout(refresh, 150); };
  // 只聽 input（選單與核取方塊也會觸發）：change 在失焦時才來，會在按下「執行」的瞬間把按鈕停用
  D('#wBody').oninput = later;
  D('#wCancel').onclick = () => { if (busy) td.invoke('cancel', sid); else toolDlg.close(); };
  D('#wInsert').onclick = () => { toolDlg.close(); insertSql(sql); editor.focus(); };
  D('#wRun').onclick = async () => {
    const now = ui.state.sessions.find((x) => x.id === sid);
    if (now && now.pending) {
      const r = await td.dialog.message({ type: 'warning', message: '這條連線有未提交的交易', detail: '執行 DDL 會同時提交目前的交易。', buttons: ['提交並執行', '取消'], defaultId: 1, cancelId: 1 });
      if (r.response !== 0) return;
    }
    busy = true;
    D('#wRun').disabled = true;
    D('#wCancel').textContent = '停止';
    try {
      const r = await td.invoke('execute', { sid, text: sql, mode: 'all', binds: {} });
      applyState(r.state);
      const bad = r.results.find((/** @type {any} */ x) => !x.ok);
      const invalid = r.results.flatMap((/** @type {any} */ x) => x.compileErrors || []);
      if (!bad && !invalid.length) {
        toolDlg.close();
        showResults(sid, r.results, `已執行 ${r.executed} 句`);
        td.toast(`${w.title}：完成`, 'success');
      } else if (bad) {
        const doneCount = r.results.length - 1;
        message('err', `第 ${r.results.length} / ${r.total} 句失敗：${E(bad.error).replace(/\n/g, '<br>')}${doneCount ? `<br>前 ${doneCount} 句已經生效，不會復原` : ''}`);
        if (doneCount && w.onFailed) w.onFailed();
      } else {
        message('err', `已建立，但有編譯錯誤：<br>${invalid.map((/** @type {any} */ e) => `第 ${e.line} 行：${E(e.text)}`).join('<br>')}`);
      }
      if (sid === ui.activeSid) loadObjects();
    } catch (err) { message('err', E(msgOf(err))); } finally {
      busy = false;
      if (toolDlg.open) { D('#wRun').disabled = !sql; D('#wCancel').textContent = '取消'; }
    }
  };
  toolDlg.oncancel = (e) => { if (busy) e.preventDefault(); };
  toolDlg.showModal();
  if (w.init) w.init(refresh);
  refresh();
}

/* ───────── 建立 / 修改資料表 ───────── */

/** @typedef {{ orig?: string, name: string, type: string, nullable: boolean, default: string, comment: string, pk?: boolean, identity?: boolean, virtual?: boolean, locked?: boolean, drop?: boolean }} Col */

/** 欄位編輯表格 @param {Col[]} cols @param {boolean} alter */
function columnTable(cols, alter) {
  const row = (/** @type {Col} */ c, /** @type {number} */ i) => {
    const off = c.drop ? 'disabled' : '';
    const fixed = c.locked || c.drop ? 'disabled' : '';
    const tip = c.identity && alter ? '自動編號' : c.virtual ? '虛擬欄位' : '';
    return `<tr data-i="${i}" class="${c.drop ? 'dropped' : alter && !c.orig ? 'added' : ''}">
      <td><input data-k="name" value="${E(c.name)}" ${off} aria-label="欄位名稱"></td>
      <td><input data-k="type" list="typeList" value="${E(c.type)}" ${fixed} title="${tip}" aria-label="型別"></td>
      <td class="c"><input type="checkbox" data-k="notnull" ${c.nullable ? '' : 'checked'} ${off} aria-label="NOT NULL"></td>
      ${alter ? '' : `<td class="c"><input type="checkbox" data-k="pk" ${c.pk ? 'checked' : ''} aria-label="主鍵"></td><td class="c"><input type="checkbox" data-k="identity" ${c.identity ? 'checked' : ''} aria-label="自動編號"></td>`}
      <td><input data-k="default" value="${E(c.default)}" ${fixed} placeholder="${tip || '例如 SYSDATE、0、\'Y\''}" aria-label="預設值"></td>
      <td><input data-k="comment" value="${E(c.comment)}" ${off} aria-label="說明"></td>
      <td class="c"><button type="button" class="ghost" data-del="${i}">${c.drop ? '復原' : '刪除'}</button></td></tr>`;
  };
  return `<table><thead><tr><th>欄位</th><th>型別</th><th class="c">NOT NULL</th>${alter ? '' : '<th class="c">主鍵</th><th class="c">自動編號</th>'}<th>預設值</th><th>說明</th><th></th></tr></thead><tbody>${cols.map(row).join('')}</tbody></table>`;
}

/** 綁定欄位表格的編輯、刪除與新增 @param {() => Col[]} get @param {boolean} alter @param {() => void} refresh */
function bindColumnTable(get, alter, refresh) {
  const box = D('#wCols');
  const draw = () => { box.innerHTML = columnTable(get(), alter); };
  box.addEventListener('input', (/** @type {Event} */ e) => {
    const el = /** @type {HTMLInputElement} */ (e.target);
    const c = get()[Number(el.closest('tr')?.dataset.i)];
    const k = el.dataset.k;
    if (!c || !k) return;
    if (k === 'notnull') c.nullable = !el.checked;
    else if (el.type === 'checkbox') /** @type {any} */ (c)[k] = el.checked;
    else /** @type {any} */ (c)[k] = el.value;
  });
  box.addEventListener('click', (/** @type {Event} */ e) => {
    const b = /** @type {HTMLElement} */ (e.target).closest('[data-del]');
    if (!(b instanceof HTMLElement)) return;
    const i = Number(b.dataset.del);
    const c = get()[i];
    if (c.orig) c.drop = !c.drop; else get().splice(i, 1);
    draw();
    refresh();
  });
  D('#wAdd').onclick = () => {
    get().push({ name: '', type: '', nullable: true, default: '', comment: '' });
    draw();
    box.querySelector('tbody tr:last-child input').focus();
  };
  draw();
  return draw;
}

function wizardCreateTable() {
  /** @type {Col[]} */
  const cols = [
    { name: 'ID', type: 'NUMBER', nullable: false, default: '', comment: '', pk: true, identity: true },
    { name: '', type: '', nullable: true, default: '', comment: '' },
  ];
  openWizard({
    title: '建立資料表', kind: 'createTable',
    body: `<div class="wform"><label>資料表名稱<input id="wName"></label><label class="grow">說明<input id="wComment"></label></div>
      <div class="wtable" id="wCols"></div><button type="button" class="secondary" id="wAdd">＋ 新增欄位</button>`,
    spec: () => ({ name: D('#wName').value, comment: D('#wComment').value, columns: cols }),
    init: (refresh) => { bindColumnTable(() => cols, false, refresh); D('#wName').focus(); },
  });
}

/** 資料表選單 @param {string} selected @param {string[]} types */
const tableOptions = (selected, ...types) => objectsOf(...types).map((o) => `<option value="${E(o.NAME)}" ${o.NAME === selected ? 'selected' : ''}>${E(o.NAME)}${o.TYPE === 'VIEW' ? '（檢視表）' : ''}</option>`).join('');

/** 預設選取的資料表：側欄選取的，沒有時為第一個 @param {string} [name] @param {string[]} types */
function pickTable(name, ...types) {
  const list = objectsOf(...types).map((o) => o.NAME);
  if (!list.length) { td.toast('這個 schema 沒有可用的資料表', 'warn'); return null; }
  return [name, ui.selectedObject].find((n) => n && list.includes(n)) || list[0];
}

/** @param {string} [name] */
function wizardAlterTable(name) {
  const sel = pickTable(name, 'TABLE');
  if (!sel || !ready()) return;
  /** @type {any} */ let original = null;
  /** @type {Col[]} */ let cols = [];
  /** @type {() => void} */ let load = () => {};
  openWizard({
    title: '修改資料表欄位', kind: 'alterTable',
    body: `<div class="wform"><label>資料表<select id="wTable">${tableOptions(sel, 'TABLE')}</select></label><label>名稱<input id="wName"></label><label class="grow">說明<input id="wComment"></label></div>
      <div class="wtable" id="wCols"></div><button type="button" class="secondary" id="wAdd">＋ 新增欄位</button>`,
    spec: () => {
      if (!original) throw new Error('讀取結構中…');
      return { table: original.name, newName: D('#wName').value, comment: D('#wComment').value, original, columns: cols };
    },
    init: (refresh) => {
      const draw = bindColumnTable(() => cols, true, refresh);
      load = async () => {
        const table = D('#wTable').value;
        original = null;
        cols = [];
        draw();
        try {
          const r = await td.invoke('tools.table', { sid: ui.activeSid, owner: schemaSel.value, name: table });
          if (D('#wTable').value !== table) return;
          original = { name: table, ...r };
          cols = r.columns.map((/** @type {Col} */ c) => ({ ...c, orig: c.name }));
          D('#wName').value = table;
          D('#wComment').value = r.comment;
          draw();
          refresh();
        } catch (err) { td.toast(msgOf(err), 'error'); }
      };
      D('#wTable').addEventListener('change', load);
      load();
    },
    onFailed: () => { td.toast('部分變更已生效，已重新載入欄位', 'warn'); load(); },
  });
}

/* ───────── 索引、觸發程序、檢視表 ───────── */

/** 讀取欄位名稱並畫成核取方塊 @param {string} boxSel @param {string} table @param {(c: any) => string} [extra] */
async function columnChecks(boxSel, table, extra = () => '') {
  const box = D(boxSel);
  box.innerHTML = '<span class="hint">載入欄位中…</span>';
  try {
    const r = await td.invoke('tools.table', { sid: ui.activeSid, owner: schemaSel.value, name: table });
    if (box.isConnected) box.innerHTML = r.columns.map((/** @type {any} */ c) => `<label><input type="checkbox" value="${E(c.name)}">${E(c.name)}${extra(c)}</label>`).join('');
    return r.columns;
  } catch (err) { box.innerHTML = `<span class="err">${E(msgOf(err))}</span>`; return []; }
}
/** @param {string} sel @returns {string[]} */
const checked = (sel) => [...toolDlg.querySelectorAll(`${sel} input[type=checkbox]:checked`)].map((x) => /** @type {HTMLInputElement} */ (x).value);

/** @param {string} [name] */
function wizardCreateIndex(name) {
  const sel = pickTable(name, 'TABLE');
  if (!sel || !ready()) return;
  /** @type {string[]} 依勾選順序，決定索引的欄位順序 */ let order = [];
  openWizard({
    title: '建立索引', kind: 'createIndex',
    body: `<div class="wform"><label>資料表<select id="wTable">${tableOptions(sel, 'TABLE')}</select></label><label class="grow">索引名稱<input id="wName" placeholder="留空時自動命名"></label>
      <label class="ck"><input type="checkbox" id="wUnique">唯一（UNIQUE）</label></div>
      <div class="hint">欄位（依勾選的順序排列）</div><div class="ckRow" id="wColsCk"></div>`,
    spec: () => ({ table: D('#wTable').value, name: D('#wName').value, unique: D('#wUnique').checked, columns: order.map((n) => ({ name: n })) }),
    init: (refresh) => {
      const load = async () => { order = []; await columnChecks('#wColsCk', D('#wTable').value); refresh(); };
      D('#wTable').addEventListener('change', load);
      D('#wColsCk').addEventListener('change', () => { const now = checked('#wColsCk'); order = [...order.filter((n) => now.includes(n)), ...now.filter((n) => !order.includes(n))]; });
      load();
    },
  });
}

/** 觸發程序範本 @type {Record<string, { text: string, body: (cols: string[]) => string, timing?: string, events?: string[], row?: boolean, declare?: string }>} */
const TRIGGER_TEMPLATES = {
  touch: { text: '自動填入更新時間', timing: 'BEFORE', events: ['INSERT', 'UPDATE'], row: true, body: (c) => `:NEW.${c.find((x) => /UPDATE|MODIF/i.test(x)) || 'UPDATED_AT'} := SYSDATE;` },
  check: { text: '檢查資料並拒絕', timing: 'BEFORE', events: ['INSERT', 'UPDATE'], row: true, body: (c) => `IF :NEW.${c[1] || c[0]} IS NULL THEN\n  RAISE_APPLICATION_ERROR(-20001, '${c[1] || c[0]} 不可空白');\nEND IF;` },
  audit: { text: '寫入異動紀錄', timing: 'AFTER', events: ['INSERT', 'UPDATE', 'DELETE'], row: true, declare: 'v_action VARCHAR2(10);', body: (c) => `v_action := CASE WHEN INSERTING THEN 'INSERT' WHEN UPDATING THEN 'UPDATE' ELSE 'DELETE' END;\n-- 請改成實際的紀錄表\nINSERT INTO audit_log (action, row_key, changed_by, changed_at)\nVALUES (v_action, NVL(:NEW.${c[0]}, :OLD.${c[0]}), USER, SYSDATE);` },
  blank: { text: '空白', body: () => 'NULL;' },
};

/** @param {string} [name] */
function wizardCreateTrigger(name) {
  const sel = pickTable(name, 'TABLE', 'VIEW');
  if (!sel || !ready()) return;
  const isView = () => ui.objects.some((o) => o.NAME === D('#wTable').value && o.TYPE === 'VIEW');
  openWizard({
    title: '建立觸發程序', kind: 'createTrigger',
    body: `<div class="wform"><label>資料表 / 檢視表<select id="wTable">${tableOptions(sel, 'TABLE', 'VIEW')}</select></label><label class="grow">觸發程序名稱<input id="wName"></label>
        <label>範本<select id="wTpl">${Object.entries(TRIGGER_TEMPLATES).map(([k, t]) => `<option value="${k}">${t.text}</option>`).join('')}</select></label></div>
      <div class="wform"><label>時機<select id="wTiming"></select></label>
        ${['INSERT', 'UPDATE', 'DELETE'].map((e) => `<label class="ck"><input type="checkbox" class="wEv" value="${e}">${e}</label>`).join('')}
        <label class="ck"><input type="checkbox" id="wRow">每一列（FOR EACH ROW）</label><label class="grow">WHEN 條件（選填，不加冒號）<input id="wWhen" placeholder="例如 NEW.status = 'A'"></label></div>
      <details><summary class="hint">只在更新這些欄位時觸發（UPDATE OF，不選 = 全部）</summary><div class="ckRow" id="wOf"></div></details>
      <label class="hint">變數宣告（選填）<textarea id="wDeclare" rows="1"></textarea></label>
      <label class="hint">內容（BEGIN 與 END 之間）<textarea id="wText" rows="6"></textarea></label>`,
    spec: () => ({
      name: D('#wName').value, table: D('#wTable').value, isView: isView(), timing: D('#wTiming').value,
      events: [...toolDlg.querySelectorAll('.wEv:checked')].map((x) => /** @type {HTMLInputElement} */ (x).value),
      updateOf: checked('#wOf'), row: D('#wRow').checked, when: D('#wWhen').value, declare: D('#wDeclare').value, body: D('#wText').value,
    }),
    init: (refresh) => {
      /** @type {string[]} */ let columns = [];
      let autoName = '';
      const template = () => {
        const t = TRIGGER_TEMPLATES[D('#wTpl').value];
        if (t.timing) {
          if (!isView()) D('#wTiming').value = t.timing;
          toolDlg.querySelectorAll('.wEv').forEach((x) => { const i = /** @type {HTMLInputElement} */ (x); i.checked = (t.events || []).includes(i.value); });
          D('#wRow').checked = !!t.row;
        }
        D('#wDeclare').value = t.declare || '';
        D('#wText').value = t.body(columns.length ? columns : ['ID']);
        refresh();
      };
      const load = async () => {
        const view = isView();
        D('#wTiming').innerHTML = (view ? ['INSTEAD OF'] : ['BEFORE', 'AFTER']).map((x) => `<option>${x}</option>`).join('');
        D('#wRow').disabled = view;
        D('#wWhen').disabled = view;
        if (!D('#wName').value || D('#wName').value === autoName) { autoName = `${D('#wTable').value}_TRG`; D('#wName').value = autoName; }
        columns = (await columnChecks('#wOf', D('#wTable').value)).map((/** @type {any} */ c) => c.name);
        template();
      };
      D('#wTable').addEventListener('change', load);
      D('#wTpl').addEventListener('change', template);
      load();
    },
  });
}

/** 建立或編輯檢視表 @param {string} [name] 編輯既有的檢視表 */
async function wizardView(name) {
  const s = ready();
  if (!s) return;
  /** @type {any} */ let old = { query: '', option: '', comment: '' };
  if (name) {
    try { old = await td.invoke('tools.viewText', { sid: s.id, owner: schemaSel.value, name }); } catch (err) { td.toast(msgOf(err), 'error'); return; }
  }
  const tables = tableOptions('', 'TABLE', 'VIEW');
  openWizard({
    title: name ? '編輯檢視表' : '建立檢視表', kind: 'createView',
    body: `<div class="wform"><label>檢視表名稱<input id="wName" value="${E(name && !/^[A-Z][A-Z0-9_$#]*$/.test(name) ? `"${name}"` : name)}"></label><label class="grow">說明<input id="wComment" value="${E(old.comment)}"></label>
        <label>限制<select id="wOption"><option value="">無</option><option value="readonly">唯讀（READ ONLY）</option><option value="check">檢查條件（CHECK OPTION）</option></select></label>
        <label class="ck"><input type="checkbox" id="wReplace" ${name ? 'checked' : ''}>取代同名檢視表</label><label class="ck"><input type="checkbox" id="wForce">FORCE</label></div>
      ${tables ? `<details ${name ? '' : 'open'}><summary class="hint">從資料表產生查詢</summary><div class="wform" style="margin-top:6px"><label>資料表<select id="wTable">${tables}</select></label><button type="button" class="secondary" id="wGen">產生查詢</button></div><div class="ckRow" id="wColsCk"></div></details>` : ''}
      <label class="hint">查詢<textarea id="wText" rows="8" placeholder="SELECT …">${E(old.query)}</textarea></label>
      <div class="wfoot" style="margin-top:4px"><button type="button" class="secondary" id="wTest">試跑查詢（前 20 列）</button><span id="wTestMsg" class="hint"></span></div><div id="wTestOut"></div>`,
    spec: () => ({ name: D('#wName').value, comment: D('#wComment').value, option: D('#wOption').value, replace: D('#wReplace').checked, force: D('#wForce').checked, query: D('#wText').value }),
    init: (refresh) => {
      D('#wOption').value = old.option;
      if (tables) {
        const load = () => columnChecks('#wColsCk', D('#wTable').value);
        D('#wTable').addEventListener('change', load);
        D('#wGen').onclick = () => {
          const id = (/** @type {string} */ n) => (/^[A-Z][A-Z0-9_$#]*$/.test(n) ? n : `"${n}"`);
          const cols = checked('#wColsCk');
          D('#wText').value = `SELECT ${cols.length ? cols.map(id).join(',\n       ') : '*'}\nFROM ${qualified(D('#wTable').value)}`;
          refresh();
        };
        load();
      }
      D('#wTest').onclick = async () => {
        D('#wTestMsg').textContent = '執行中…';
        D('#wTestOut').innerHTML = '';
        try {
          const r = await td.invoke('tools.testQuery', { sid: s.id, query: D('#wText').value });
          D('#wTestMsg').textContent = `${r.rows.length} 列　${r.ms} ms`;
          D('#wTestOut').innerHTML = `<div class="xtbl"><table class="grid"><thead><tr>${r.columns.map((/** @type {any} */ c) => `<th>${E(c.name)}</th>`).join('')}</tr></thead><tbody>${r.rows.map((/** @type {any[]} */ row) => `<tr>${row.map((v) => (v === null ? '<td class="null">NULL</td>' : `<td>${E(v)}</td>`)).join('')}</tr>`).join('')}</tbody></table></div>`;
        } catch (err) { D('#wTestMsg').innerHTML = `<span class="err">${E(msgOf(err))}</span>`; }
      };
    },
  });
}

/** 結構畫面上的按鈕（app.js 的 showDescribe 呼叫） @param {string} name @param {boolean} view */
function bindObjectTools(name, view) {
  $('#dAlter').onclick = () => (view ? wizardView(name) : wizardAlterTable(name));
  $('#dTrigger').onclick = () => wizardCreateTrigger(name);
  if (view) return;
  $('#dIndex').onclick = () => wizardCreateIndex(name);
  $('#dDbml').onclick = () => openExport('dbml', name);
  $('#dDump').onclick = () => openExport('dump', name);
}

/* ───────── DBML、傾印 ───────── */

/** @param {'dbml' | 'dump'} mode @param {string} [name] 預先勾選的資料表 */
function openExport(mode, name) {
  const s = cur();
  if (!s) { td.toast('請先連線', 'warn'); return; }
  const sid = s.id;
  const owner = schemaSel.value;
  const tables = objectsOf('TABLE').map((o) => o.NAME);
  if (!tables.length) { td.toast('這個 schema 沒有資料表', 'warn'); return; }
  const picked = new Set(name ? [name] : tables.length === 1 ? tables : []);
  const dump = mode === 'dump';
  toolDlg.innerHTML = `<h2>${dump ? '匯出傾印檔' : '產生 DBML'}</h2>
    <div class="wform"><label class="grow">資料表<input id="xFilter" placeholder="篩選"></label><button type="button" class="secondary" id="xAll">全選</button><button type="button" class="secondary" id="xNone">全不選</button><span class="hint" id="xCount"></span></div>
    <div class="picker" id="xList"></div>
    <div class="ckRow" style="margin-top:8px">${dump ? '<label><input type="checkbox" id="xStructure" checked>結構（資料表、索引、外鍵、觸發程序）</label><label><input type="checkbox" id="xData" checked>資料（INSERT）</label>' : ''}
      <label><input type="checkbox" id="xSchema">加上 schema 名稱</label></div>
    ${dump ? '<div class="hint">存成 .sql，可用本工具「執行全部」、SQL*Plus 或 SQLcl 匯入。使用專用連線讀取同一時間點的資料，不含尚未提交的變更。</div>' : '<div class="hint">可貼到 dbdiagram.io 檢視關聯圖。</div>'}
    <div id="xOut"></div>
    <div class="wfoot"><span id="xMsg" class="hint"></span><span class="spacer"></span><button class="secondary" id="xClose">關閉</button><button id="xGo">${dump ? '選擇檔案並匯出' : '產生'}</button></div>`;
  let busy = false;
  const draw = () => {
    const q = D('#xFilter').value.trim().toUpperCase();
    D('#xList').innerHTML = tables.filter((t) => !q || t.toUpperCase().includes(q)).map((t) => `<label><input type="checkbox" value="${E(t)}" ${picked.has(t) ? 'checked' : ''}>${E(t)}</label>`).join('') || '<div class="sideEmpty">沒有符合的資料表</div>';
    count();
  };
  const count = () => { D('#xCount').textContent = `已選 ${picked.size} / ${tables.length}`; D('#xGo').disabled = busy || !picked.size; };
  const visible = () => [...toolDlg.querySelectorAll('#xList input')].map((x) => /** @type {HTMLInputElement} */ (x).value);
  D('#xFilter').oninput = draw;
  D('#xAll').onclick = () => { visible().forEach((t) => picked.add(t)); draw(); };
  D('#xNone').onclick = () => { visible().forEach((t) => picked.delete(t)); draw(); };
  D('#xList').onchange = (/** @type {Event} */ e) => { const i = /** @type {HTMLInputElement} */ (e.target); if (i.checked) picked.add(i.value); else picked.delete(i.value); count(); };
  D('#xClose').onclick = () => { if (busy && dump) td.invoke('tools.dumpCancel'); else toolDlg.close(); };
  toolDlg.oncancel = (e) => { if (busy) e.preventDefault(); };
  D('#xGo').onclick = async () => {
    busy = true;
    count();
    D('#xOut').innerHTML = '';
    D('#xMsg').textContent = '處理中…';
    if (dump) D('#xClose').textContent = '取消匯出';
    const list = tables.filter((t) => picked.has(t));
    try {
      if (dump) {
        const r = await td.invoke('tools.dump', { sid, owner, tables: list, structure: D('#xStructure').checked, data: D('#xData').checked, schemaPrefix: D('#xSchema').checked });
        if (!r) D('#xMsg').textContent = '';
        else if (r.cancelled) D('#xMsg').textContent = '已取消，沒有留下檔案';
        else {
          const total = r.counts.reduce((/** @type {number} */ n, /** @type {any} */ c) => n + c.rows, 0);
          D('#xMsg').textContent = '';
          D('#xOut').innerHTML = `<div class="xbanner ok">已匯出 ${r.tables} 個資料表${r.counts.length ? `，共 ${total.toLocaleString()} 列` : ''}：${E(r.file)} <button class="ghost" id="xShow">在資料夾中顯示</button></div>${r.warnings.length ? `<div class="xbanner warn">${r.warnings.map(E).join('<br>')}</div>` : ''}`;
          D('#xShow').onclick = () => td.shell.showItemInFolder(r.file);
        }
      } else {
        const r = await td.invoke('tools.dbml', { sid, owner, tables: list, schemaPrefix: D('#xSchema').checked });
        D('#xMsg').textContent = `${list.length} 個資料表`;
        D('#xOut').innerHTML = `${r.skipped.length ? `<div class="xbanner warn">參照的資料表沒有選取，略過 ${r.skipped.length} 個外鍵：${r.skipped.slice(0, 5).map(E).join('、')}${r.skipped.length > 5 ? '…' : ''}</div>` : ''}
          <textarea id="xText" rows="12" readonly style="margin-top:8px">${E(r.dbml)}</textarea><div class="wfoot" style="margin-top:4px"><button class="secondary" id="xCopy">複製</button><button class="secondary" id="xSave">存成 .dbml</button></div>`;
        D('#xCopy').onclick = async () => { const done = await copyText(r.dbml); td.toast(done ? '已複製' : '無法複製到剪貼簿', done ? 'success' : 'error'); };
        D('#xSave').onclick = async () => {
          try { const f = await td.invoke('tools.saveText', { text: r.dbml, name: owner, ext: 'dbml', label: 'DBML' }); if (f) td.toast(`已儲存 ${f}`, 'success'); } catch (err) { td.toast(msgOf(err), 'error'); }
        };
      }
    } catch (err) {
      D('#xMsg').textContent = '';
      D('#xOut').innerHTML = `<div class="xbanner err">${E(msgOf(err)).replace(/\n/g, '<br>')}</div>`;
    } finally {
      busy = false;
      D('#xClose').textContent = '關閉';
      count();
    }
  };
  draw();
  toolDlg.showModal();
}
td.on('dump.progress', (p) => {
  const el = D('#xMsg');
  if (el) el.textContent = `${p.index + 1} / ${p.total}　${p.table}　${p.stage === 'structure' ? '讀取結構…（第一次較久）' : `${p.rows.toLocaleString()} 列`}`;
});

/* ───────── PL/SQL 原始碼、執行 ───────── */

/** @typedef {{ owner: string, name: string, type: string, line: number }} Breakpoint */
/** @type {Map<string, Breakpoint>} */
const breakpoints = new Map();
const bpKey = (/** @type {Breakpoint} */ b) => JSON.stringify([ui.activeSid, b.owner, b.name, b.type, b.line]);
/** 這條連線的中斷點 */
const currentBreakpoints = () => [...breakpoints].filter(([k]) => JSON.parse(k)[0] === ui.activeSid).map(([, b]) => b);

/** @param {string[]} lines @param {{ owner: string, name: string, type: string }} at @param {{ now?: number, errors?: { line: number, text: string }[] }} [opt] */
function sourceHtml(lines, at, opt = {}) {
  const bad = new Map((opt.errors || []).map((e) => [e.line, e.text]));
  return lines.map((l, i) => {
    const n = i + 1;
    const bp = at.name && breakpoints.has(bpKey({ ...at, line: n }));
    return `<div class="ln ${bp ? 'bp' : ''} ${bad.has(n) ? 'bad' : ''} ${n === opt.now ? 'now' : ''}" data-line="${n}" title="${E(bad.get(n) || '')}"><button type="button" aria-label="第 ${n} 行中斷點">${n}</button><span>${E(l) || ' '}</span></div>`;
  }).join('');
}

/** 檢視程序 / 函式 / 套件 / 觸發程序的原始碼 @param {string} name @param {string} type */
async function showSource(name, type) {
  const sid = ui.activeSid;
  const owner = schemaSel.value;
  ui.selectedObject = name;
  renderObjects();
  try {
    const r = await td.invoke('tools.source', { sid, owner, name, type });
    if (sid !== ui.activeSid) return;
    let part = r.parts.length - 1; // 套件先看本體
    const draw = () => {
      const p = r.parts[part];
      const at = { owner, name, type: p.type };
      $('#tabs').innerHTML = resultTabs(-1) + r.parts.map((/** @type {any} */ x, /** @type {number} */ i) => `<button class="${i === part ? 'on' : ''}" data-part="${i}">${E(name)}${r.parts.length > 1 ? (x.type === 'PACKAGE' ? ' 規格' : ' 本體') : ''}</button>`).join('');
      $('#pane').innerHTML = `<div class="row" style="padding:8px 12px"><b>${E(qualified(name))}</b><span class="badge">${E(KIND[type].text)}</span>${p.errors.length ? `<span class="badge err">${p.errors.length} 個編譯錯誤</span>` : ''}
          <span class="muted" style="font-size:12px">點行號可設定中斷點</span><span class="spacer"></span>
          ${r.programs.length ? '<button id="sRun">執行 / 偵錯…</button>' : ''}<button class="ghost" id="sEdit">放進編輯器</button></div>
        ${p.errors.length ? `<div class="msg" style="padding-top:0"><pre class="err">${p.errors.map((/** @type {any} */ e) => E(`第 ${e.line} 行：${e.text}`)).join('\n')}</pre></div>` : ''}
        <div class="src" id="srcBox">${sourceHtml(p.lines, at, { errors: p.errors })}</div>`;
      $('#tabs').querySelectorAll('[data-part]').forEach((b) => { /** @type {HTMLElement} */ (b).onclick = () => { part = Number(/** @type {HTMLElement} */ (b).dataset.part); draw(); }; });
      if (r.programs.length) $('#sRun').onclick = () => openProgram(r.programs);
      $('#sEdit').onclick = () => { insertSql(`CREATE OR REPLACE ${p.lines.join('\n').trimEnd()}\n/`); editor.focus(); };
      $('#srcBox').onclick = (e) => {
        const b = /** @type {HTMLElement} */ (e.target).closest('.ln > button');
        const line = Number(/** @type {HTMLElement | null} */ (b && b.parentElement)?.dataset.line);
        if (!line) return;
        const bp = { ...at, line };
        if (!breakpoints.delete(bpKey(bp))) breakpoints.set(bpKey(bp), bp);
        b?.parentElement?.classList.toggle('bp', breakpoints.has(bpKey(bp)));
      };
    };
    draw();
  } catch (err) { if (sid === ui.activeSid) showMessage('無法讀取原始碼', msgOf(err), true); }
}

/** 記住每個程式上次輸入的參數 @type {Map<string, Record<string, { mode: string, value: string }>>} */
const lastValues = new Map();

/** 輸入參數並執行或偵錯 @param {any[]} programs */
async function openProgram(programs) {
  const s = ready();
  if (!s) return;
  const sid = s.id;
  let prog = programs[0];
  const keyOf = () => JSON.stringify([prog.owner, prog.pkg, prog.name, prog.overload]);
  const label = (/** @type {any} */ p) => `${p.name}${p.overload ? ` #${p.overload}` : ''}（${p.args.map((/** @type {any} */ a) => a.name).join(', ')}）${p.returns ? ` → ${p.returns.type}` : ''}`;
  toolDlg.innerHTML = `<h2>執行 PL/SQL</h2>
    <div class="wform"><label class="grow">程式<select id="pSel">${programs.map((p, i) => `<option value="${i}">${E(label(p))}</option>`).join('')}</select></label></div>
    <div class="wtable" id="pArgs"></div>
    <div class="ckRow"><label><input type="checkbox" id="pEntry" checked>偵錯時停在第一行</label><label><input type="checkbox" id="pEx" checked>發生例外時停下</label><label><input type="checkbox" id="pCommit">偵錯完成後提交（預設回滾）</label></div>
    <div id="pMsg"></div>
    <div class="wfoot"><button class="ghost" id="pTpl" title="含宣告的呼叫區塊，可自行修改">產生呼叫區塊</button><span class="spacer"></span><button class="secondary" id="pCancel">取消</button><button class="secondary" id="pDebug">偵錯</button><button id="pRun">執行</button></div>`;
  const draw = () => {
    const last = lastValues.get(keyOf()) || {};
    const rows = prog.args.map((/** @type {any} */ a, /** @type {number} */ i) => {
      const v = last[a.name] || { mode: a.defaulted ? 'default' : 'value', value: '' };
      const input = a.dir === 'OUT' ? '<span class="hint">執行後顯示</span>' : !a.kind && !a.defaulted ? '<span class="warn">無法直接輸入，請用「產生呼叫區塊」'
        : `<div style="display:grid;grid-template-columns:110px 1fr;gap:6px"><select data-i="${i}" class="pm" aria-label="輸入方式">${a.kind ? `<option value="value" ${v.mode === 'value' ? 'selected' : ''}>輸入值</option><option value="null" ${v.mode === 'null' ? 'selected' : ''}>NULL</option>` : ''}${a.defaulted ? `<option value="default" ${v.mode === 'default' ? 'selected' : ''}>使用預設值</option>` : ''}</select>
          ${a.kind === 'boolean' ? `<select data-i="${i}" class="pv" aria-label="${E(a.name)}"><option value="true">TRUE</option><option value="false" ${v.value === 'false' ? 'selected' : ''}>FALSE</option></select>`
    : `<input data-i="${i}" class="pv" aria-label="${E(a.name)}" value="${E(v.value)}" placeholder="${a.kind === 'date' || a.kind === 'timestamp' ? 'YYYY-MM-DD [HH:MM:SS]' : a.kind === 'raw' ? '十六進位' : ''}">`}</div>`;
      return `<tr><td><code>${E(a.name)}</code></td><td>${E(a.type)}</td><td>${E(a.dir)}</td><td style="width:55%">${input}</td></tr>`;
    }).join('');
    D('#pArgs').innerHTML = prog.args.length ? `<table><thead><tr><th>參數</th><th>型別</th><th>方向</th><th>值</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="sideEmpty">這個程式沒有參數</div>';
    const sync = () => toolDlg.querySelectorAll('.pm').forEach((m) => { const x = /** @type {HTMLSelectElement} */ (m); const input = D(`.pv[data-i="${x.dataset.i}"]`); if (input) input.disabled = x.value !== 'value'; });
    D('#pArgs').onchange = sync;
    sync();
    const first = D('.pv:not(:disabled)');
    if (first) first.focus();
  };
  const collect = () => {
    /** @type {Record<string, { mode: string, value: string }>} */ const values = {};
    prog.args.forEach((/** @type {any} */ a, /** @type {number} */ i) => {
      const m = D(`.pm[data-i="${i}"]`);
      const v = D(`.pv[data-i="${i}"]`);
      values[a.name] = { mode: m ? m.value : 'null', value: v ? v.value : '' };
    });
    lastValues.set(keyOf(), values);
    return values;
  };
  const fail = (/** @type {unknown} */ err) => { D('#pMsg').innerHTML = `<div class="xbanner err">${E(msgOf(err)).replace(/\n/g, '<br>')}</div>`; };
  D('#pSel').onchange = () => { prog = programs[Number(D('#pSel').value)]; D('#pMsg').innerHTML = ''; draw(); };
  D('#pCancel').onclick = () => toolDlg.close();
  D('#pTpl').onclick = async () => { const t = await td.invoke('tools.callTemplate', { program: prog }); toolDlg.close(); insertSql(t); editor.focus(); };
  D('#pRun').onclick = async () => {
    const values = collect();
    toolDlg.close(); // 執行期間可用主畫面的「停止」與「強制中斷」
    setFoot('執行中…');
    try {
      const r = await td.invoke('tools.runProgram', { sid, program: prog, values });
      showResults(sid, r.results, r.results[0].ok ? `已執行 ${prog.name}，${r.results[0].ms} ms` : `${prog.name} 發生錯誤`);
    } catch (err) {
      setFoot('');
      toolDlg.showModal();
      fail(err);
    }
  };
  D('#pDebug').onclick = async () => {
    const values = collect();
    const opt = { stopAtEntry: D('#pEntry').checked, stopOnException: D('#pEx').checked, commit: D('#pCommit').checked };
    const objects = new Map([[`${prog.owner}.${prog.pkg || prog.name}`, { owner: prog.owner, name: prog.pkg || prog.name }], ...currentBreakpoints().map((b) => /** @type {[string, any]} */ ([`${b.owner}.${b.name}`, b]))]);
    try {
      const need = [];
      for (const o of objects.values()) if ((await td.invoke('debug.check', { sid, owner: o.owner, name: o.name })).needCompile) need.push(o.name);
      if (need.length) {
        const a = await td.dialog.message({ type: 'question', message: '要以 DEBUG 模式重新編譯嗎？', detail: `${need.join('、')} 沒有偵錯資訊，無法停在中斷點或讀取變數。\n重新編譯不會改變程式內容，但正在使用它的其他人可能會受影響。`, buttons: ['重新編譯並偵錯', '取消'], defaultId: 0, cancelId: 1 });
        if (a.response !== 0) return;
      }
      toolDlg.close();
      await startDebug({ sid, program: prog, values, compile: need.length > 0, breakpoints: currentBreakpoints(), ...opt });
    } catch (err) { fail(err); }
  };
  draw();
  toolDlg.oncancel = null;
  toolDlg.showModal();
}

/* ───────── 偵錯畫面 ───────── */

const dbgState = {
  sid: '',
  busy: false,
  /** @type {any} */ pos: null,
  /** @type {string[]} */ watches: [],
  /** @type {Map<string, any>} 上一步的值，用來標示變更 */ before: new Map(),
};
/** @param {string} sel @returns {any} */
const G = (sel) => dbgDlg.querySelector(sel);

/** @param {any} req */
async function startDebug(req) {
  Object.assign(dbgState, { sid: req.sid, busy: true, pos: null, before: new Map() });
  dbgDlg.innerHTML = `<div id="dbgBar"><button data-cmd="continue" title="執行到下一個中斷點（F8）">▶ 繼續</button><button class="secondary" data-cmd="over" title="執行一行，不進入呼叫的程式（F10）">單步</button>
      <button class="secondary" data-cmd="into" title="進入呼叫的程式（F11）">進入</button><button class="secondary" data-cmd="out" title="執行到目前的程式返回（Shift + F11）">跳出</button>
      <span id="dbgWhere">準備中…</span><button class="danger" id="dbgStop" title="中止程式並回滾">■ 停止偵錯</button></div>
    <div class="src" id="dbgSrc"></div>
    <div id="dbgSide"><h3>變數</h3><div id="dbgVars"></div><h3>監看</h3><div id="dbgWatch"></div><form class="w" id="dbgWatchForm"><input placeholder="加入監看，例如 v_list(1)、pkg.g_total" aria-label="加入監看"></form><h3>呼叫堆疊</h3><div id="dbgStack"></div></div>`;
  G('#dbgBar').onclick = (/** @type {Event} */ e) => { const b = /** @type {HTMLElement} */ (e.target).closest('[data-cmd]'); if (b instanceof HTMLElement) debugStep(String(b.dataset.cmd)); };
  G('#dbgStop').onclick = stopDebug;
  G('#dbgSrc').onclick = toggleDebugBreakpoint;
  G('#dbgSide').onclick = editVariable;
  G('#dbgWatchForm').onsubmit = (/** @type {Event} */ e) => {
    e.preventDefault();
    const i = G('#dbgWatchForm input');
    const n = i.value.trim();
    if (n && !dbgState.watches.includes(n)) dbgState.watches.push(n);
    i.value = '';
    renderWatches();
  };
  dbgButtons();
  dbgDlg.showModal();
  try {
    const r = await td.invoke('debug.start', req);
    if (r.failedBreakpoints && r.failedBreakpoints.length) td.toast(`無法設定中斷點：${r.failedBreakpoints.map((/** @type {Breakpoint} */ b) => `${b.name} 第 ${b.line} 行`).join('、')}`, 'warn');
    applyDebug(r);
  } catch (err) { debugFailed(err); }
}

function dbgButtons() {
  dbgDlg.querySelectorAll('[data-cmd]').forEach((b) => { /** @type {HTMLButtonElement} */ (b).disabled = dbgState.busy; });
}

/** @param {unknown} err */
function debugFailed(err) {
  if (!dbgDlg.open) return; // 使用者已停止
  dbgDlg.close();
  td.dialog.message({ type: 'error', message: '偵錯已結束', detail: msgOf(err) });
}

/** @param {any} r */
function applyDebug(r) {
  dbgState.busy = false;
  if (r.finished) {
    dbgDlg.close();
    const sql = '-- 偵錯';
    const [first, ...cursors] = r.results || [];
    showResults(dbgState.sid, [r.ok ? { ok: true, kind: 'plsql', sql, ms: 0, output: r.output, bound: (first && first.bound) || [] } : { ok: false, sql, error: r.error, code: r.code, output: r.output }, ...cursors],
      `偵錯完成，${r.ended === 'commit' ? '變更已提交' : '變更已回滾'}`);
    return;
  }
  const old = dbgState.pos;
  dbgState.before = new Map(old && old.name === r.name ? old.variables.map((/** @type {any} */ v) => [v.name, v.value]) : []);
  dbgState.pos = r;
  G('#dbgWhere').innerHTML = `${r.reason === 'exception' ? `<span class="badge err">例外${r.oer ? ` ORA-${String(r.oer).padStart(5, '0')}` : ''}</span> ` : ''}<b>${E(r.name || '編輯器的區塊')}</b>　第 ${r.line} 行`;
  G('#dbgSrc').innerHTML = sourceHtml(r.source, { owner: r.owner, name: r.name, type: r.type }, { now: r.line });
  G('#dbgSrc .now')?.scrollIntoView({ block: 'center' });
  G('#dbgVars').innerHTML = r.variables.map(variableHtml).join('') || '<div class="st hint">這一行沒有可讀取的變數</div>';
  G('#dbgStack').innerHTML = r.stack.map((/** @type {any} */ f) => `<div class="st">${E(f.name)}：${f.line}</div>`).join('');
  dbgButtons();
  renderWatches();
}

/** @param {any} v */
function variableHtml(v) {
  const changed = dbgState.before.has(v.name) && dbgState.before.get(v.name) !== v.value;
  const text = v.ok ? (v.value === null ? '<span class="faint">NULL</span>' : E(v.value)) : `<span class="faint">${E(v.note)}</span>`;
  return `<div class="v ${changed ? 'chg' : ''}" data-name="${E(v.name)}"><span title="${E(v.name)}">${E(v.name)}</span><span title="${E(v.value)}">${text}</span>${v.ok ? '<button class="ghost" data-edit>修改</button>' : '<span></span>'}</div>`;
}

async function renderWatches() {
  const box = G('#dbgWatch');
  if (!dbgState.watches.length) { box.innerHTML = ''; return; }
  if (dbgState.busy) return;
  try { box.innerHTML = (await td.invoke('debug.values', dbgState.watches, 0)).map(variableHtml).join(''); } catch (err) { box.innerHTML = `<div class="st err">${E(msgOf(err))}</div>`; }
}

/** @param {string} cmd */
async function debugStep(cmd) {
  if (dbgState.busy || !dbgState.pos) return;
  dbgState.busy = true;
  dbgButtons();
  G('#dbgWhere').textContent = '執行中…';
  try { applyDebug(await td.invoke('debug.step', cmd)); } catch (err) { debugFailed(err); }
}

async function stopDebug() {
  dbgDlg.close();
  setFoot('正在停止偵錯…');
  try { await td.invoke('debug.stop'); setFoot('已停止偵錯，變更已回滾'); } catch (err) { td.toast(msgOf(err), 'error'); }
}

/** @param {Event} e */
async function toggleDebugBreakpoint(e) {
  const b = /** @type {HTMLElement} */ (e.target).closest('.ln > button');
  const p = dbgState.pos;
  if (!b || !p || dbgState.busy) return;
  if (!p.name) { td.toast('編輯器的區塊不支援中斷點，請用單步', 'info'); return; }
  const at = { owner: p.owner, name: p.name, type: p.type, line: Number(/** @type {HTMLElement} */ (b.parentElement).dataset.line) };
  const on = !breakpoints.has(bpKey(at));
  try {
    const r = await td.invoke('debug.breakpoint', at, on);
    if (on && !r.ok) { td.toast('這一行附近沒有可執行的程式', 'warn'); return; }
    const real = { ...at, line: on ? r.line : at.line };
    if (on) breakpoints.set(bpKey(real), real); else breakpoints.delete(bpKey(real));
    G(`#dbgSrc [data-line="${real.line}"]`).classList.toggle('bp', on);
  } catch (err) { td.toast(msgOf(err), 'error'); }
}

/** @param {Event} e */
function editVariable(e) {
  const b = /** @type {HTMLElement} */ (e.target).closest('[data-edit]');
  const row = /** @type {HTMLElement | null} */ (b && b.closest('.v'));
  if (!row || dbgState.busy) return;
  const name = String(row.dataset.name);
  const cell = row.children[1];
  cell.innerHTML = '<input placeholder="100、\'文字\'、SYSDATE" aria-label="新的值">';
  const input = /** @type {HTMLInputElement} */ (cell.firstChild);
  input.focus();
  input.onkeydown = async (k) => {
    if (k.key === 'Escape') { k.preventDefault(); k.stopPropagation(); applyDebug(dbgState.pos); return; }
    if (k.key !== 'Enter') return;
    k.preventDefault();
    try {
      const v = await td.invoke('debug.setValue', name, input.value);
      row.outerHTML = variableHtml(v);
      const known = dbgState.pos.variables.find((/** @type {any} */ x) => x.name === name);
      if (known) known.value = v.value;
    } catch (err) { td.toast(msgOf(err), 'error'); }
  };
}

dbgDlg.addEventListener('cancel', async (e) => {
  e.preventDefault();
  const r = await td.dialog.message({ type: 'question', message: '停止偵錯？', detail: '程式會中止，變更會回滾。', buttons: ['停止', '繼續偵錯'], defaultId: 1, cancelId: 1 });
  if (r.response === 0) stopDebug();
});
dbgDlg.addEventListener('keydown', (e) => {
  const cmd = e.key === 'F8' ? 'continue' : e.key === 'F10' ? 'over' : e.key === 'F11' ? (e.shiftKey ? 'out' : 'into') : '';
  if (cmd) { e.preventDefault(); debugStep(cmd); }
});
td.on('debug.progress', (msg) => { const el = G('#dbgWhere'); if (el && dbgState.busy) el.textContent = `${msg}…`; });

/* ───────── 工具選單 ───────── */

/** @type {Record<string, () => void>} */
const TOOLS = {
  createTable: wizardCreateTable,
  alterTable: () => wizardAlterTable(),
  createIndex: () => wizardCreateIndex(),
  createTrigger: () => wizardCreateTrigger(),
  createView: () => { wizardView(); },
  debugBlock: () => { const s = ready(); if (s) startDebug({ sid: s.id, text: editor.value, cursor: editor.selectionStart, stopAtEntry: true, compile: false, breakpoints: currentBreakpoints() }); },
  dbml: () => openExport('dbml'),
  dump: () => openExport('dump'),
};
$('#toolsBtn').onclick = (e) => { e.stopPropagation(); $('#toolsMenu').hidden = !$('#toolsMenu').hidden; };
$('#toolsMenu').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('[data-tool]');
  if (!(b instanceof HTMLElement)) return;
  $('#toolsMenu').hidden = true;
  TOOLS[String(b.dataset.tool)]();
});
document.addEventListener('click', (e) => { if (!$('#toolsMenu').contains(/** @type {Node} */ (e.target))) $('#toolsMenu').hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#toolsMenu').hidden = true; });
