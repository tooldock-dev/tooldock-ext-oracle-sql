// @ts-check
/** Oracle SQL 工具：畫面 */
const td = window.tooldock;

/** @template {HTMLElement} [T=HTMLElement] @param {string} sel @returns {T} */
const $ = (sel) => /** @type {T} */ (document.querySelector(sel));

/**
 * SQL 編輯器（CodeMirror 6，見 src-ui/sql-editor.js）：介面與 <textarea> 相同
 * @typedef {{ value: string, readonly selectionStart: number, readonly selectionEnd: number,
 *   setSelectionRange(start: number, end: number): void,
 *   setRangeText(text: string, start?: number, end?: number, selectMode?: 'end' | 'preserve'): void,
 *   focus(): void, addEventListener(type: string, fn: (e: Event) => void): void, dispatchEvent(e: Event): boolean,
 *   format(): { changed: boolean, selection: boolean, formatted: number, skippedPlsql: number, failed: { sql: string, error: string }[] } }} SqlEditorApi
 */
/** @type {SqlEditorApi} */
const editor = /** @type {any} */ (window).SqlEditor.create($('#sql'), {
  placeholder: 'SELECT * FROM user_tables;',
  keys: {
    'Mod-Enter': () => run('current'),
    'Shift-Mod-Enter': () => run('all'),
    'Mod-s': () => openSaveSnippet(),
    'Shift-Alt-f': () => formatEditor(),
  },
});
/** @type {HTMLSelectElement} */
const profileSel = $('#profile');
/** @type {HTMLInputElement} */
const autoCommit = $('#autoCommit');
/** @type {HTMLSelectElement} */
const schemaSel = $('#schema');

/** @typedef {{ id: string, name: string, host: string, port: number, serviceName: string, user: string, connectString?: string }} Profile */
/** @typedef {{ id: string, seq: number, profile: Profile, pending: boolean, running: boolean, stopping: boolean, dbName: string, schema: string, serverVersion: string }} Session */
/** @typedef {{ sessions: Session[], maxSessions: number, autoCommit: boolean, maxRows: number }} State */
/** @typedef {{ id: string, name: string, sql: string, updatedAt: number }} Snippet */
/** @typedef {{ NAME: string, TYPE: string, NUM_ROWS: number | null, COMMENTS: string | null, STATUS: string }} DbObject */
/**
 * 每條連線各自的工作區：切換連線時保存 / 還原
 * @typedef {{ sql: string, sel: [number, number], results: any[], active: number, objects: DbObject[], schemas: string[], currentSchema: string, schema: string, selectedObject: string, foot: string, loadedSnippet: Snippet | null }} Workspace
 */

const ui = {
  /** @type {Profile[]} */ profiles: [],
  /** @type {string[]} */ savedPasswords: [],
  secretsAvailable: false,
  /** @type {string[]} */ history: [],
  /** @type {Snippet[]} */ snippets: [],
  /** @type {State} */ state: { sessions: [], maxSessions: 5, autoCommit: false, maxRows: 500 },
  /** @type {string | null} 目前操作的連線 id（第一條 = 連線設定 id，之後為「設定 id#2」…） */ activeSid: null,
  /** @type {any[]} */ results: [],
  active: 0,
  /** @type {DbObject[]} */ objects: [],
  /** @type {string[]} */ schemas: [],
  currentSchema: '',
  selectedObject: '',
  /** @type {Snippet | null} */ loadedSnippet: null,
  /** @type {Profile | null} 正在建立的連線 */ connecting: null,
};
/** @type {Map<string, Workspace>} */
const workspaces = new Map();

/** @param {unknown} err */
const msgOf = (err) => (err instanceof Error ? err.message : String(err));
/** @param {string} sel */
const btn = (sel) => /** @type {HTMLButtonElement} */ ($(sel));
/** @returns {Session | null} */
const cur = () => ui.state.sessions.find((s) => s.id === ui.activeSid) || null;
/** 分頁上的名稱：同一組設定的第二條起加上 #編號 @param {Session} s */
const sessName = (s) => `${s.profile.name}${s.seq > 1 ? ` #${s.seq}` : ''}`;
/** 這組連線設定已開啟的連線（依編號排序） @param {string} profileId */
const sessionsOf = (profileId) => ui.state.sessions.filter((s) => s.profile.id === profileId).sort((a, b) => a.seq - b.seq);
/** @param {Profile} p */
const target = (p) => `${p.user}@${p.connectString || `${p.host}:${p.port}/${p.serviceName}`}`;

/* ───────── 編輯器內容（每條連線各自保存） ───────── */

/** @param {string | null} sid */
const sqlKey = (sid) => `sql:${sid || '_'}`;
/** @param {string | null} sid @returns {string | null} */
function loadSql(sid) {
  try { return localStorage.getItem(sqlKey(sid)); } catch { return null; }
}
function storeSql() {
  try { localStorage.setItem(sqlKey(ui.activeSid), editor.value); } catch { /* 忽略 */ }
}

/* ───────── 狀態 ───────── */

/** 後端狀態（所有連線）變更 @param {State} s */
function applyState(s) {
  ui.state = { sessions: s.sessions, maxSessions: s.maxSessions, autoCommit: s.autoCommit, maxRows: s.maxRows };
  const ids = new Set(s.sessions.map((x) => x.id));
  for (const id of [...workspaces.keys()]) if (!ids.has(id)) workspaces.delete(id);
  if (ui.activeSid && !ids.has(ui.activeSid)) {
    // 目前的連線已中斷（例如從 × 、狀態列或指令中斷），切到剩下的連線
    ui.activeSid = null;
    const next = s.sessions[0];
    if (next) { switchTo(next.id); return; }
    resetWorkspace();
  }
  renderSessions();
  renderProfiles();
  applyActive();
}

/** 依目前連線更新按鈕與資訊列 */
function applyActive() {
  const s = cur();
  const st = ui.state;
  btn('#runBtn').disabled = !s || s.running;
  btn('#runAllBtn').disabled = !s || s.running;
  btn('#cancelBtn').disabled = !(s && s.running);
  // 已送出停止但資料庫還沒回應：同一個按鈕改成強制中斷
  btn('#cancelBtn').textContent = stopLabel(ui.activeSid);
  btn('#cancelBtn').title = s && s.stopping ? '資料庫還沒有回應停止要求；可以直接切斷連線' : '停止目前的指令，連線與交易保留';
  updateEditDialog();
  dxButtons();
  btn('#commitBtn').disabled = !(s && s.pending);
  btn('#rollbackBtn').disabled = !(s && s.pending);
  btn('#ddlOpen').disabled = !s || s.running;
  autoCommit.checked = st.autoCommit;

  const selected = profileSel.value;
  const selectedOpen = sessionsOf(selected).length > 0;
  const onSelected = !!(s && s.profile.id === selected);
  const full = st.sessions.length >= st.maxSessions;
  $('#connectBtn').textContent = selectedOpen ? (onSelected ? '已連線' : '切換') : '連線';
  btn('#connectBtn').disabled = !!ui.connecting || onSelected || (!selectedOpen && full && ui.profiles.length > 0);
  btn('#connectBtn').title = !selectedOpen && full
    ? `已達 ${st.maxSessions} 條連線上限，請先中斷其中一條`
    : `開啟這組連線；已開啟時切換過去（最多同時 ${st.maxSessions} 條）`;
  // 這組設定已開啟時，可以再開一條（各自獨立的交易與工作區）
  btn('#connectNewBtn').hidden = !selectedOpen;
  btn('#connectNewBtn').disabled = full || !!ui.connecting;
  btn('#connectNewBtn').title = full
    ? `已達 ${st.maxSessions} 條連線上限，請先中斷其中一條`
    : '用同一組連線設定再開一條連線：交易、編輯器與查詢結果都和原本的分開';

  if (ui.connecting) {
    $('#connInfo').innerHTML = `<button class="ghost" id="connCancel" title="不再等待這次連線">取消連線</button> <span class="badge info">連線到「${td.escape(ui.connecting.name)}」中…</span>`;
  } else $('#connInfo').innerHTML = s
    ? `<span class="badge ok">${td.escape(sessName(s))}</span> ${td.escape(target(s.profile))}${s.pending ? ' <span class="badge warn">有未提交的交易</span>' : ''}`
    : st.sessions.length ? '' : '<span class="badge">未連線</span>';
  $('#footRight').textContent = s && s.running ? (s.stopping ? '正在停止…' : '執行中…') : `最多顯示 ${st.maxRows} 列　${st.autoCommit ? '自動提交' : '手動提交'}`;
}

function renderSessions() {
  const list = ui.state.sessions;
  const bar = $('#sessBar');
  bar.hidden = !list.length;
  bar.innerHTML = list.map((s, i) => {
    const dot = s.running ? 'running' : s.pending ? 'pending' : '';
    const tip = `${target(s.profile)}${s.pending ? '\n有未提交的交易' : ''}${s.running ? '\n執行中' : ''}\n⌘/Ctrl + ${i + 1} 切換`;
    return `<button class="sess ${s.id === ui.activeSid ? 'on' : ''}" data-sid="${td.escape(s.id)}" title="${td.escape(tip)}">
      <span class="dot ${dot}"></span>${td.escape(sessName(s))}<span class="x" data-close="${td.escape(s.id)}" title="中斷這條連線">×</span></button>`;
  }).join('') + `<span id="sessCount">${list.length} / ${ui.state.maxSessions} 條連線${list.length > 1 ? ' <button class="ghost" id="closeAll">全部中斷</button>' : ''}</span>`;
}

$('#sessBar').addEventListener('click', (e) => {
  const t = /** @type {HTMLElement} */ (e.target);
  const x = t.closest('[data-close]');
  if (t.id === 'closeAll') { closeAll(); return; }
  if (x instanceof HTMLElement) { e.stopPropagation(); closeSession(String(x.dataset.close)); return; }
  const b = t.closest('.sess');
  if (b instanceof HTMLElement) switchTo(String(b.dataset.sid));
});
$('#sessBar').addEventListener('auxclick', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('.sess');
  if (e.button === 1 && b instanceof HTMLElement) closeSession(String(b.dataset.sid));
});

function saveWorkspace() {
  if (!ui.activeSid) return;
  workspaces.set(ui.activeSid, {
    sql: editor.value,
    sel: [editor.selectionStart, editor.selectionEnd],
    results: ui.results,
    active: ui.active,
    objects: ui.objects,
    schemas: ui.schemas,
    currentSchema: ui.currentSchema,
    schema: schemaSel.value,
    selectedObject: ui.selectedObject,
    foot: $('#footMsg').textContent || '',
    loadedSnippet: ui.loadedSnippet,
  });
}

/** 沒有連線時：清空結果與資料表，編輯器內容保留 */
function resetWorkspace() {
  ui.results = [];
  ui.active = 0;
  ui.objects = [];
  ui.schemas = [];
  ui.currentSchema = '';
  ui.selectedObject = '';
  renderSchemaOptions('');
  renderObjects();
  showEmpty();
}

/** 切換目前操作的連線：保存目前的編輯器、結果、資料表，還原目標連線的 @param {string} sid */
async function switchTo(sid) {
  if (sid === ui.activeSid) return;
  saveWorkspace();
  ui.activeSid = sid;
  const w = workspaces.get(sid);
  if (w) {
    editor.value = w.sql;
    ui.results = w.results;
    ui.active = w.active;
    ui.objects = w.objects;
    ui.schemas = w.schemas;
    ui.currentSchema = w.currentSchema;
    ui.selectedObject = w.selectedObject;
    ui.loadedSnippet = w.loadedSnippet;
    renderSchemaOptions(w.schema);
    setFoot(w.foot);
    editor.setSelectionRange(w.sel[0], w.sel[1]);
  } else {
    // 第一次切到這條連線：沿用它上次的 SQL；沒有的話保留目前編輯器內容
    const saved = loadSql(sid);
    if (saved != null) { editor.value = saved; ui.loadedSnippet = null; }
    ui.results = [];
    ui.active = 0;
    ui.objects = [];
    ui.schemas = [];
    ui.currentSchema = '';
    ui.selectedObject = '';
    renderSchemaOptions('');
    setFoot('');
  }
  storeSql();
  const s = cur();
  if (s && ui.profiles.some((p) => p.id === s.profile.id)) profileSel.value = s.profile.id;
  renderSessions();
  applyActive();
  renderObjects();
  if (ui.results.length) renderResults(); else showEmpty();
  editor.focus();
  if (!w || !w.schemas.length || !w.objects.length) await loadSchemas();
}

/** 中斷一條連線；有未提交的交易時先詢問 @param {string} sid */
async function closeSession(sid) {
  const s = ui.state.sessions.find((x) => x.id === sid);
  if (!s) return;
  if (s.running) { await forceStop(s, false); return; }
  let opts = {};
  if (s.pending) {
    const r = await td.dialog.message({ type: 'question', message: `「${sessName(s)}」有未提交的交易`, detail: '中斷連線前要提交（Commit）還是回滾（Rollback）？', buttons: ['Commit', 'Rollback', '取消'], defaultId: 1, cancelId: 2 });
    if (r.response === 2) return;
    opts = { commit: r.response === 0 };
  }
  if (hasEdits(sid) && !(await confirmDiscard('中斷連線'))) return;
  try {
    applyState(await td.invoke('disconnect', sid, opts));
    setFoot(`已中斷「${sessName(s)}」`);
  } catch (err) { td.toast(msgOf(err), 'error'); }
}

/** 這條連線有尚未儲存的資料編輯 @param {string} sid */
const hasEdits = (sid) => (sid === ui.activeSid ? ui.results : (workspaces.get(sid)?.results || [])).some(editDirty);

/**
 * 強制中斷：直接切斷連線，不等資料庫回應
 * @param {Session} s @param {boolean} offerReconnect 提供「重新連線」選項（保留分頁與工作區）
 */
async function forceStop(s, offerReconnect) {
  const detail = `直接切斷連線，不等資料庫回應。${s.pending ? '\n未提交的交易會回滾。' : ''}${hasEdits(s.id) ? '\n中斷後不重新連線時，尚未儲存的資料變更會放棄。' : ''}\n已經送出的指令，資料庫端可能還要一段時間才會結束。`;
  const buttons = offerReconnect ? ['強制中斷並重新連線', '只中斷', '取消'] : ['停止並中斷', '取消'];
  const r = await td.dialog.message({ type: 'warning', message: `「${sessName(s)}」還有指令在執行，要強制中斷嗎？`, detail, buttons, defaultId: buttons.length - 1, cancelId: buttons.length - 1 });
  if (r.response === buttons.length - 1) return;
  const now = ui.state.sessions.find((x) => x.id === s.id);
  if (!now) return;
  if (!now.running && offerReconnect) { td.toast('指令已經停止，不需要強制中斷', 'info'); return; }
  try {
    const f = await td.invoke('forceStop', s.id, { reconnect: offerReconnect && r.response === 0 });
    applyState(f.state);
    if (f.error) td.dialog.message({ type: 'error', message: `已中斷「${sessName(s)}」，但無法重新連線`, detail: f.error });
    else setFoot(`已強制中斷「${sessName(s)}」${f.reconnected ? '並重新連線' : ''}`);
  } catch (err) { td.toast(msgOf(err), 'error'); }
}

async function closeAll() {
  const list = ui.state.sessions;
  const busy = list.filter((s) => s.running).length;
  const pending = list.filter((s) => s.pending).length;
  const edits = list.filter((s) => hasEdits(s.id)).length;
  const notes = [busy ? `${busy} 條還有指令在執行，會強制停止` : '', pending ? `${pending} 條有未提交的交易，會回滾` : '', edits ? `${edits} 條有尚未儲存的資料變更，會放棄` : ''].filter(Boolean);
  const r = await td.dialog.message({ type: notes.length ? 'warning' : 'question', message: `中斷全部 ${list.length} 條連線？`, detail: notes.join('\n'), buttons: ['全部中斷', '取消'], defaultId: 1, cancelId: 1 });
  if (r.response !== 0) return;
  try { applyState(await td.invoke('disconnectAll')); setFoot('已中斷全部連線'); } catch (err) { td.toast(msgOf(err), 'error'); }
}

function renderProfiles() {
  const selected = profileSel.value;
  const open = new Set(ui.state.sessions.map((s) => s.profile.id));
  profileSel.innerHTML = ui.profiles.length
    ? ui.profiles.map((p) => `<option value="${p.id}">${open.has(p.id) ? '● ' : ''}${ui.savedPasswords.includes(p.id) ? '🔑 ' : ''}${td.escape(p.name)}</option>`).join('')
    : '<option value="">（尚無連線設定）</option>';
  if (ui.profiles.some((p) => p.id === selected)) profileSel.value = selected;
  else if (cur() && ui.profiles.some((p) => p.id === cur()?.profile.id)) profileSel.value = /** @type {Session} */ (cur()).profile.id;
}
profileSel.addEventListener('change', applyActive);

async function refresh() {
  const s = await td.invoke('state');
  ui.profiles = s.profiles;
  ui.savedPasswords = s.savedPasswords;
  ui.secretsAvailable = s.secretsAvailable;
  ui.history = s.history;
  ui.snippets = s.snippets;
  applyState(s);
  renderProfiles();
  renderSnippets();
  applyActive();
  // 畫面重新載入時後端連線還在：切到第一條
  if (!ui.activeSid && s.sessions.length) await switchTo(s.sessions[0].id);
}

/* ───────── 連線設定 ───────── */

/** @type {HTMLDialogElement} */ const dlg = $('#dlg');
/** @type {HTMLFormElement} */ const form = $('#form');

/** @param {Profile | null} p */
function openProfile(p) {
  const el = /** @type {any} */ (form.elements);
  $('#dlgTitle').textContent = p ? '編輯連線' : '新增連線';
  el.profileId.value = p ? p.id : '';
  el.name.value = p ? p.name : '';
  el.host.value = p ? p.host : 'localhost';
  el.port.value = p ? p.port : 1521;
  el.serviceName.value = p ? p.serviceName : '';
  el.user.value = p ? p.user : '';
  el.connectString.value = p ? p.connectString || '' : '';
  btn('#removeProfile').hidden = !p;
  $('#savedPwRow').hidden = !(p && ui.savedPasswords.includes(p.id));
  dlg.showModal();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const { profileId, ...data } = Object.fromEntries(new FormData(form));
  try {
    const saved = await td.invoke('saveProfile', { ...data, id: profileId || undefined });
    dlg.close();
    await refresh();
    profileSel.value = saved.id;
    applyActive();
    if (sessionsOf(saved.id).length) td.toast('連線設定已儲存，重新連線後才會套用', 'info');
  } catch (err) { td.toast(msgOf(err), 'error'); }
});
$('#cancelDlg').onclick = () => dlg.close();
$('#newProfile').onclick = () => openProfile(null);
$('#editProfile').onclick = () => openProfile(ui.profiles.find((p) => p.id === profileSel.value) || null);
$('#removeProfile').onclick = async () => {
  const id = /** @type {any} */ (form.elements).profileId.value;
  const open = sessionsOf(id);
  const detail = `記住的密碼也會一併清除。${open.length ? `\n這組連線目前開啟中，會先中斷${open.length > 1 ? `全部 ${open.length} 條` : ''}${open.some((x) => x.pending) ? '（未提交的交易會回滾）' : ''}。` : ''}`;
  const r = await td.dialog.message({ type: 'warning', message: '刪除這個連線設定？', detail, buttons: ['刪除', '取消'], defaultId: 1, cancelId: 1 });
  if (r.response !== 0) return;
  await td.invoke('removeProfile', id);
  dlg.close();
  refresh();
};
$('#forgetPw').onclick = async () => {
  ui.savedPasswords = await td.invoke('forgetPassword', /** @type {any} */ (form.elements).profileId.value);
  $('#savedPwRow').hidden = true;
  renderProfiles();
  td.toast('已清除記住的密碼', 'success');
};

/* ───────── 連線 ───────── */

/** @type {HTMLDialogElement} */ const pwDlg = $('#pwDlg');
/** @type {HTMLFormElement} */ const pwForm = $('#pwForm');

/** @param {any} r */
async function afterConnect(r) {
  ui.savedPasswords = r.savedPasswords || ui.savedPasswords;
  applyState(r);
  renderProfiles();
  await switchTo(r.session.id);
  applyActive();
  if (!r.already) setFoot(`已連線「${sessName(r.session)}」：${r.session.dbName}（schema ${r.session.schema}），Oracle ${r.session.serverVersion}`);
  if (r.rememberError) td.toast(r.rememberError, 'warn');
}

/** 建立連線；期間可以取消。取消時回傳 null @param {Profile} p @param {string | null} password @param {Record<string, any>} opts */
async function invokeConnect(p, password, opts) {
  ui.connecting = p;
  applyActive();
  try {
    const r = await td.invoke('connect', p.id, password, opts);
    if (r.cancelled) { setFoot(`已取消連線「${p.name}」`); return null; }
    return r;
  } finally {
    ui.connecting = null;
    applyActive();
  }
}
$('#connInfo').addEventListener('click', (e) => {
  if (/** @type {HTMLElement} */ (e.target).id === 'connCancel' && ui.connecting) td.invoke('cancelConnect', ui.connecting.id);
});

/** @param {string} title @param {unknown} err */
function connectFailed(title, err) {
  applyActive();
  td.dialog.message({ type: 'error', message: title, detail: msgOf(err) });
}

/** @param {Profile} p @param {string} [reason] @param {boolean} [newSession] 另開一條 */
function askPassword(p, reason, newSession = false) {
  $('#pwTarget').textContent = p.name;
  pwForm.reset();
  pwForm.dataset.pid = p.id;
  pwForm.dataset.newSession = newSession ? '1' : '';
  $('#pwReason').hidden = !reason;
  $('#pwReason').textContent = reason || '';
  $('#rememberRow').hidden = !ui.secretsAvailable;
  $('#rememberNA').hidden = ui.secretsAvailable;
  pwDlg.showModal();
}

/**
 * 連線（已開啟時切換過去）；newSession 時用同一組設定另開一條
 * @param {boolean} newSession
 */
async function connectSelected(newSession) {
  const p = ui.profiles.find((x) => x.id === profileSel.value);
  if (!p) { openProfile(null); return; }
  const open = sessionsOf(p.id);
  if (open.length && !newSession) { await switchTo(open[0].id); return; }
  if (!ui.savedPasswords.includes(p.id)) { askPassword(p, undefined, newSession); return; }
  // 有記住密碼：直接連線
  try {
    const r = await invokeConnect(p, null, { newSession: newSession || undefined });
    if (!r) return;
    if (r.needPassword) { applyActive(); askPassword(p, r.reason, newSession); return; }
    await afterConnect(r);
  } catch (err) {
    connectFailed(`無法連線到「${p.name}」`, err);
  }
}
$('#connectBtn').onclick = () => connectSelected(false);
$('#connectNewBtn').onclick = () => connectSelected(true);
$('#pwCancel').onclick = () => pwDlg.close();
pwForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(pwForm);
  const password = String(fd.get('password') || '');
  const remember = ui.secretsAvailable && fd.get('remember') === 'on';
  const p = ui.profiles.find((x) => x.id === pwForm.dataset.pid);
  pwDlg.close();
  if (!p) return;
  try {
    const r = await invokeConnect(p, password, { remember: remember || undefined, newSession: pwForm.dataset.newSession === '1' || undefined });
    if (!r) return;
    await afterConnect(r);
    if (remember && !r.rememberError) td.toast('已記住密碼，下次連線不需再輸入', 'success');
  } catch (err) {
    connectFailed(`無法連線到「${p.name}」`, err);
  }
});

/* ───────── 參數 ───────── */

/** @type {HTMLDialogElement} */ const bindDlg = $('#bindDlg');
/** @type {HTMLFormElement} */ const bindForm = $('#bindForm');
/** @type {((v: Record<string, { type: string, value: string }> | null) => void) | null} */
let bindResolve = null;

/**
 * @param {{ name: string, last: { type: string, value: string } | null }[]} list
 * @returns {Promise<Record<string, { type: string, value: string }> | null>}
 */
function askBinds(list) {
  // 依參數名稱推測型別（只是預設值，可在對話框中更改）
  const guess = (/** @type {string} */ n) => {
    if (/date|day|time|_dt$|^dt_|since|until|_at$|_from$|_to$|^from_|^to_/i.test(n)) return 'date';
    if (/^(id|n|no|num|qty|amount|price|count|limit|offset|year|month|age)$|_id$|_no$|_num$|_qty$|_count$|amount|price|salary|^min_|^max_/i.test(n)) return 'number';
    return 'string';
  };
  $('#bindRows').innerHTML = list.map((b, i) => {
    const type = b.last ? b.last.type : guess(b.name);
    const value = b.last ? b.last.value : '';
    const opt = (/** @type {string} */ v, /** @type {string} */ t) => `<option value="${v}" ${v === type ? 'selected' : ''}>${t}</option>`;
    return `<span class="bn">:${td.escape(b.name)}</span>
      <select data-i="${i}" class="bt">${opt('string', '文字')}${opt('number', '數字')}${opt('date', '日期')}${opt('null', 'NULL')}</select>
      <input data-i="${i}" class="bv" value="${td.escape(value)}" placeholder="${type === 'date' ? 'YYYY-MM-DD [HH:MM:SS]' : ''}" ${type === 'null' ? 'disabled' : ''}>`;
  }).join('');
  $('#bindRows').querySelectorAll('select.bt').forEach((s) => {
    s.addEventListener('change', () => {
      const sel = /** @type {HTMLSelectElement} */ (s);
      const input = /** @type {HTMLInputElement} */ ($(`#bindRows input[data-i="${sel.dataset.i}"]`));
      input.disabled = sel.value === 'null';
      input.placeholder = sel.value === 'date' ? 'YYYY-MM-DD [HH:MM:SS]' : '';
    });
  });
  bindDlg.showModal();
  const first = /** @type {HTMLInputElement | null} */ ($('#bindRows input.bv'));
  if (first) { first.focus(); first.select(); }
  return new Promise((resolve) => {
    bindResolve = (values) => {
      if (!values) { resolve(null); return; }
      resolve(values);
    };
    bindForm.dataset.names = JSON.stringify(list.map((b) => b.name));
  });
}

bindForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const names = JSON.parse(bindForm.dataset.names || '[]');
  /** @type {Record<string, { type: string, value: string }>} */
  const values = {};
  names.forEach((/** @type {string} */ n, /** @type {number} */ i) => {
    const type = /** @type {HTMLSelectElement} */ ($(`#bindRows select[data-i="${i}"]`)).value;
    const value = /** @type {HTMLInputElement} */ ($(`#bindRows input[data-i="${i}"]`)).value;
    values[n.toUpperCase()] = { type, value };
  });
  bindDlg.close();
  if (bindResolve) bindResolve(values);
  bindResolve = null;
});
$('#bindCancel').onclick = () => { bindDlg.close(); if (bindResolve) bindResolve(null); bindResolve = null; };

/* ───────── 執行 ───────── */

/** @param {'current' | 'all'} which */
async function run(which) {
  const s = cur();
  if (!s || s.running) return;
  const sid = s.id;
  const selected = editor.selectionStart !== editor.selectionEnd;
  const text = selected ? editor.value.slice(editor.selectionStart, editor.selectionEnd) : editor.value;
  const mode = which === 'all' ? 'all' : selected ? 'selection' : 'current';
  const req = { sid, text, cursor: editor.selectionStart, mode };
  /** @type {Record<string, { type: string, value: string }> | null} */
  let binds = null;
  try {
    let r = await td.invoke('execute', req);
    if (r.needBinds) {
      if (r.range && mode === 'current') editor.setSelectionRange(r.range.start, Math.min(r.range.end + 1, editor.value.length));
      binds = await askBinds(r.needBinds);
      if (!binds) { setFoot('已取消執行'); return; }
      setFoot('執行中…');
      r = await td.invoke('execute', { ...req, binds });
    } else {
      setFoot('執行中…');
    }
    applyState(r.state);
    for (const x of r.results) x.binds = binds; // 「編輯資料」重新查詢時沿用
    const failed = r.results.find((/** @type {any} */ x) => !x.ok);
    const active = failed ? r.results.indexOf(failed) : Math.max(0, r.results.findIndex((/** @type {any} */ x) => x.kind === 'query'));
    const total = r.results.reduce((/** @type {number} */ n, /** @type {any} */ x) => n + x.ms, 0);
    const foot = r.stopped ? `已停止：執行了 ${r.results.length} / ${r.total} 句` : failed ? `第 ${r.results.length} / ${r.total} 句發生錯誤，後續指令未執行` : `已執行 ${r.executed} 句，共 ${total} ms`;
    ui.history = (await td.invoke('state')).history;
    // 還沒儲存的資料編輯留在分頁上，不會被新的結果蓋掉
    const keepEdits = (/** @type {any[]} */ old) => [...r.results, ...old.filter(editDirty)];
    if (sid !== ui.activeSid) {
      // 執行期間切到別的連線：結果留在原連線的工作區
      const w = workspaces.get(sid);
      if (w) Object.assign(w, { results: keepEdits(w.results), active, foot });
      td.toast(`「${sessName(s)}」${failed ? '執行發生錯誤' : '執行完成'}`, failed ? 'error' : 'info');
      return;
    }
    ui.results = keepEdits(ui.results);
    ui.active = active;
    if (r.range && mode === 'current') editor.setSelectionRange(r.range.start, Math.min(r.range.end + 1, editor.value.length));
    renderResults();
    setFoot(foot);
  } catch (err) {
    if (sid !== ui.activeSid) { td.toast(`「${sessName(s)}」無法執行：${msgOf(err)}`, 'error'); return; }
    showMessage('無法執行', msgOf(err), true);
    setFoot('');
  }
}

$('#runBtn').onclick = () => run('current');
$('#runAllBtn').onclick = () => run('all');
/** 要求停止這條連線目前的指令；已要求過而資料庫還沒回應時，改為詢問是否強制中斷 @param {string | null} sid */
async function stopSession(sid) {
  const find = () => ui.state.sessions.find((x) => x.id === sid);
  const s = find();
  if (!s || !s.running) return;
  if (s.stopping) { await forceStop(s, true); return; }
  try {
    applyState(await td.invoke('cancel', s.id));
    if (find()?.stopping) setFoot('已要求停止，等待資料庫回應…　太久沒有反應時可按「強制中斷」');
  } catch (err) { td.toast(msgOf(err), 'error'); }
}
/** 停止按鈕的文字 @param {string | null} sid */
const stopLabel = (sid) => (ui.state.sessions.find((x) => x.id === sid)?.stopping ? '■ 強制中斷' : '■ 停止');
$('#cancelBtn').onclick = () => stopSession(ui.activeSid);
$('#commitBtn').onclick = async () => {
  try { applyState(await td.invoke('commit', ui.activeSid)); setFoot('已提交（Commit）'); } catch (err) { td.toast(msgOf(err), 'error'); }
};
$('#rollbackBtn').onclick = async () => {
  try { applyState(await td.invoke('rollback', ui.activeSid)); setFoot('已回滾（Rollback）'); await reloadAfterRollback(); } catch (err) { td.toast(msgOf(err), 'error'); }
};
autoCommit.onchange = async () => applyState(await td.invoke('setAutoCommit', autoCommit.checked));

// ⌘/Ctrl + Enter、⌘/Ctrl + Shift + Enter、⌘/Ctrl + S、Shift + Alt + F、Tab 由編輯器處理（建立時的 keys）

/** 排版選取範圍（沒有選取時排版全部）；PL/SQL 區塊與無法解析的指令保持原樣 */
function formatEditor() {
  const r = editor.format();
  editor.focus();
  const scope = r.selection ? '選取範圍' : '';
  const notes = [];
  if (r.skippedPlsql) notes.push(`略過 ${r.skippedPlsql} 個 PL/SQL 區塊`);
  if (r.failed.length) notes.push(`${r.failed.length} 句無法解析，保持原樣`);
  if (!r.formatted) setFoot(`${scope}沒有可排版的 SQL${notes.length ? `（${notes.join('，')}）` : ''}`);
  else setFoot(`已排版${scope} ${r.formatted} 句${r.changed ? '' : '（已是排版後的格式）'}${notes.length ? `，${notes.join('，')}` : ''}　⌘/Ctrl + Z 可復原`);
  if (r.failed.length) td.toast(`${r.failed.length} 句 SQL 無法解析，未排版：${r.failed[0].error.split('\n')[0]}`, 'warn');
}
$('#formatBtn').onclick = formatEditor;
editor.addEventListener('input', storeSql);

// ⌘/Ctrl + 1~5：切換到第 N 條連線
document.addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || !/^[1-9]$/.test(e.key)) return;
  const s = ui.state.sessions[Number(e.key) - 1];
  if (!s || document.querySelector('dialog[open]')) return;
  e.preventDefault();
  switchTo(s.id);
});

/* ───────── 結果 ───────── */

/** @param {string} text */
function setFoot(text) { $('#footMsg').textContent = text; }

function showEmpty() {
  $('#tabs').innerHTML = '';
  $('#pane').innerHTML = `<div class="empty">${cur() ? '輸入 SQL 並按 ⌘/Ctrl + Enter 執行' : '連線後輸入 SQL 並按 ⌘/Ctrl + Enter 執行'}</div>`;
}

/** @param {string} title @param {string} body @param {boolean} [error] */
function showMessage(title, body, error) {
  $('#tabs').innerHTML = '';
  $('#pane').innerHTML = `<div class="msg"><b class="${error ? 'err' : ''}">${td.escape(title)}</b><pre>${td.escape(body)}</pre></div>`;
}

/** @param {any} r @param {number} i */
function tabLabel(r, i) {
  if (r.kind === 'edit') return `✎ ${td.escape(r.table)}${editDirty(r) ? ' ●' : ''}`;
  if (!r.ok) return `#${i + 1} 錯誤`;
  if (r.compileErrors && r.compileErrors.length) return `#${i + 1} 編譯錯誤`;
  if (r.kind === 'query') return `#${i + 1} 結果（${r.rows.length}${r.truncated ? '+' : ''}）`;
  return `#${i + 1} ${r.kind === 'dml' ? `${r.rowsAffected} 列` : '完成'}`;
}

/** @param {any} r */
function boundChips(r) {
  if (!r.bound || !r.bound.length) return '';
  return `<div class="chips">${r.bound.map((/** @type {any} */ b) => `<span class="chip">:${td.escape(b.name)} = ${b.value === null ? 'NULL' : td.escape(b.value)}${'out' in b ? ` → ${b.out === null ? 'NULL' : td.escape(b.out)}` : ''}</span>`).join('')}</div>`;
}

/** @param {number} active 目前的分頁；-1 = 都不是 */
const resultTabs = (active) => ui.results.map((r, i) => `<button class="${i === active ? 'on' : ''} ${r.ok ? '' : 'err'}" data-i="${i}">${tabLabel(r, i)}</button>`).join('');

function renderResults() {
  const list = ui.results;
  $('#tabs').innerHTML = resultTabs(ui.active);
  const r = list[ui.active];
  if (!r) { $('#pane').innerHTML = ''; return; }
  if (r.kind === 'edit') { renderEdit(r); return; }
  const sqlBlock = `<pre>${td.escape(r.sql.length > 2000 ? `${r.sql.slice(0, 2000)}…` : r.sql)}</pre>`;
  const out = r.output && r.output.length ? `<div class="msg"><b>DBMS_OUTPUT</b><pre>${td.escape(r.output.join('\n'))}</pre></div>` : '';
  if (!r.ok) {
    $('#pane').innerHTML = `<div class="msg"><b class="err">${td.escape(r.code || '錯誤')}</b><pre class="err">${td.escape(r.error)}</pre>${sqlBlock}</div>`;
    return;
  }
  if (r.kind !== 'query') {
    const what = r.kind === 'dml' ? `${r.rowsAffected} 列受影響${ui.state.autoCommit ? '（已自動提交）' : '（尚未提交）'}` : '執行完成';
    if (r.compileErrors && r.compileErrors.length) {
      $('#pane').innerHTML = `<div class="msg"><b class="warn">已建立，但有 ${r.compileErrors.length} 個編譯錯誤（物件無效）</b>
        <pre class="err">${r.compileErrors.map((/** @type {any} */ e) => td.escape(`第 ${e.line} 行，第 ${e.pos} 字：${e.text}`)).join('\n')}</pre>${sqlBlock}</div>`;
      return;
    }
    $('#pane').innerHTML = `<div class="msg"><b class="ok">✓ ${what}</b><span class="faint">　${r.ms} ms</span>${boundChips(r)}${sqlBlock}</div>${out}`;
    return;
  }
  const head = `<tr><th>#</th>${r.columns.map((/** @type {any} */ c) => `<th>${td.escape(c.name)}<span class="t">${td.escape(c.type)}</span></th>`).join('')}</tr>`;
  const body = r.rows.map((/** @type {any[]} */ row, /** @type {number} */ n) => `<tr><td class="rn">${n + 1}</td>${row.map((v, ci) => (v === null ? '<td class="null">NULL</td>' : `<td class="${typeof v === 'number' || r.columns[ci].type === 'NUMBER' ? 'num' : ''}" title="${td.escape(v)}">${td.escape(v)}</td>`)).join('')}</tr>`).join('');
  $('#pane').innerHTML = `<div class="row" style="padding:6px 12px;font-size:12px">
      <span class="muted">${r.rows.length} 列${r.truncated ? `（只顯示前 ${r.rows.length} 列，可在設定調整上限）` : ''}　${r.ms} ms</span>${boundChips(r)}
      <span class="spacer"></span>${r.single ? '<button class="secondary" id="editBtn" title="以 ROWID 編輯這個資料表：新增、修改、刪除資料列">✎ 編輯資料</button>' : ''}<button class="ghost" id="sqlBtn" title="把查詢結果組成 SELECT / INSERT / DELETE 指令">轉成 SQL…</button><button class="ghost" id="csvBtn" title="存成 CSV 檔（UTF-8，Excel 可直接開啟）">匯出 CSV</button>${/** @type {any} */ (td).exchange ? '<button class="ghost" id="shareBtn" title="把結果交給其他工具，例如報表產生器、資料轉換">⇄ 分享結果…</button>' : ''}</div>
    <table class="grid"><thead>${head}</thead><tbody>${body}</tbody></table>${out}`;
  $('#sqlBtn').onclick = () => openSqlExport(r);
  if (r.single) $('#editBtn').onclick = () => openEdit({ ...r.single, binds: r.binds });
  $('#csvBtn').onclick = async () => {
    try {
      const file = await td.invoke('exportCsv', { columns: r.columns, rows: r.rows });
      if (file) td.toast(`已匯出 ${file}`, 'success');
    } catch (err) { td.toast(msgOf(err), 'error'); }
  };
  const share = document.getElementById('shareBtn');
  if (share) {
    share.onclick = async () => {
      const s = cur();
      try {
        const res = await td.invoke('shareTable', { columns: r.columns, rows: r.rows, sql: r.sql, truncated: r.truncated, profile: s ? sessName(s) : '' });
        /** @type {Record<string, string>} */
        const msg = { delivered: `已交給「${res.receiver && res.receiver.name}」`, exported: `已存成 ${res.filePath}`, 'no-receiver': '沒有可接收的工具', cancelled: '已取消', error: `失敗：${res.message}` };
        td.toast(msg[res.status] || res.status, res.status === 'error' ? 'error' : 'info');
      } catch (err) { td.toast(msgOf(err), 'error'); }
    };
  }
}

$('#tabs').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('button[data-i]');
  if (b instanceof HTMLElement) { ui.active = Number(b.dataset.i); renderResults(); }
});

/* ───────── 側欄：資料表 ───────── */

document.querySelectorAll('#sideTabs button').forEach((b) => {
  b.addEventListener('click', () => {
    const pane = /** @type {HTMLElement} */ (b).dataset.pane;
    document.querySelectorAll('#sideTabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.sidePane').forEach((p) => { /** @type {HTMLElement} */ (p).hidden = p.id !== `pane-${pane}`; });
  });
});
$('#toggleSide').onclick = () => document.body.classList.toggle('side-hidden');

/** @param {string} value */
function renderSchemaOptions(value) {
  schemaSel.innerHTML = ui.schemas.map((s) => `<option value="${td.escape(s)}">${td.escape(s)}${s === ui.currentSchema ? '（目前）' : ''}</option>`).join('');
  if (value) schemaSel.value = value;
}

// 側欄的非同步載入都以發出時的連線為準：回來時已切到別的連線就丟棄（切回來時會重新載入）
async function loadSchemas() {
  const sid = ui.activeSid;
  if (!sid) return;
  $('#objList').innerHTML = '<div class="sideEmpty">載入中…</div>';
  try {
    const r = await td.invoke('listSchemas', { sid });
    if (sid !== ui.activeSid) return;
    ui.currentSchema = r.current;
    ui.schemas = r.schemas;
    renderSchemaOptions(r.current);
    await loadObjects();
  } catch (err) {
    if (sid === ui.activeSid) $('#objList').innerHTML = `<div class="sideEmpty err">${td.escape(msgOf(err))}</div>`;
  }
}

async function loadObjects() {
  const sid = ui.activeSid;
  if (!sid) return;
  $('#objList').innerHTML = '<div class="sideEmpty">載入中…</div>';
  try {
    const objects = await td.invoke('listObjects', { sid, owner: schemaSel.value });
    if (sid !== ui.activeSid) return;
    ui.objects = objects;
    renderObjects();
  } catch (err) {
    if (sid === ui.activeSid) $('#objList').innerHTML = `<div class="sideEmpty err">${td.escape(msgOf(err))}</div>`;
  }
}

/** @type {Record<string, { k: string, text: string }>} */
const KIND = {
  TABLE: { k: 'T', text: '資料表' }, VIEW: { k: 'V', text: '檢視表' }, PROCEDURE: { k: 'P', text: '程序' },
  FUNCTION: { k: 'F', text: '函式' }, PACKAGE: { k: 'K', text: '套件' }, TRIGGER: { k: 'G', text: '觸發程序' },
};
const isTable = (/** @type {string | undefined} */ type) => type === 'TABLE' || type === 'VIEW';

function renderObjects() {
  const q = /** @type {HTMLInputElement} */ ($('#objFilter')).value.trim().toUpperCase();
  const kind = /** @type {HTMLSelectElement} */ ($('#objKind')).value;
  const list = ui.objects.filter((o) => (!kind || kind.split(',').includes(o.TYPE)) && (!q || o.NAME.toUpperCase().includes(q) || (o.COMMENTS || '').toUpperCase().includes(q)));
  if (!cur()) { $('#objList').innerHTML = '<div class="sideEmpty">連線後顯示資料表</div>'; return; }
  $('#objList').innerHTML = list.length
    ? list.map((o) => `<div class="obj ${o.NAME === ui.selectedObject ? 'sel' : ''}" data-name="${td.escape(o.NAME)}" data-type="${o.TYPE}" title="${td.escape(isTable(o.TYPE) ? `${o.COMMENTS || ''}　雙擊查詢前 100 列` : KIND[o.TYPE].text)}${o.STATUS === 'INVALID' ? '　（無效：需要重新編譯）' : ''}">
        <span class="k ${KIND[o.TYPE].k}" title="${KIND[o.TYPE].text}">${KIND[o.TYPE].k}</span>
        <span class="n">${td.escape(o.NAME)}</span>${o.STATUS === 'INVALID' ? '<span class="c err">無效</span>' : ''}${o.NUM_ROWS != null ? `<span class="c">${Number(o.NUM_ROWS).toLocaleString()}</span>` : ''}</div>`).join('')
    : `<div class="sideEmpty">${ui.objects.length ? '沒有符合的項目' : '這個 schema 沒有物件'}</div>`;
}

/** 必要時加上引號，並在非目前 schema 時加上擁有者 @param {string} name */
function qualified(name) {
  const q = (/** @type {string} */ s) => (/^[A-Z][A-Z0-9_$#]*$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`);
  return schemaSel.value && schemaSel.value !== ui.currentSchema ? `${q(schemaSel.value)}.${q(name)}` : q(name);
}

/** @param {string} sql */
function insertSql(sql) {
  const before = editor.value.slice(0, editor.selectionStart);
  const prefix = before && !before.endsWith('\n') ? '\n' : '';
  editor.setRangeText(`${prefix}${sql}\n`, editor.selectionStart, editor.selectionEnd, 'end');
  const end = editor.selectionStart - 1;
  const start = end - sql.length;
  editor.setSelectionRange(start, start);
  editor.dispatchEvent(new Event('input'));
}

/** @param {string} name */
function queryTop(name) {
  insertSql(`SELECT * FROM ${qualified(name)} FETCH FIRST 100 ROWS ONLY;`);
  run('current');
}

/** @param {string} name */
async function showDescribe(name) {
  const sid = ui.activeSid;
  if (!sid) return;
  ui.selectedObject = name;
  renderObjects();
  try {
    const cols = await td.invoke('describe', { sid, owner: schemaSel.value, name });
    if (sid !== ui.activeSid) return;
    const obj = ui.objects.find((o) => o.NAME === name);
    $('#tabs').innerHTML = `${resultTabs(-1)}<button class="on">${td.escape(name)} 結構</button>`;
    $('#pane').innerHTML = `<div class="row" style="padding:8px 12px">
        <b>${td.escape(qualified(name))}</b><span class="badge">${obj && obj.TYPE === 'VIEW' ? '檢視表' : '資料表'}</span>
        <span class="muted" style="font-size:12px">${td.escape((obj && obj.COMMENTS) || '')}</span><span class="spacer"></span>
        <button class="secondary" id="dEdit" title="新增、修改、刪除資料列">✎ 編輯資料</button><button class="secondary" id="dTop">查詢前 100 列</button><button class="ghost" id="dDdl" title="逆向工程：產生這個物件的 CREATE 指令">產生 DDL</button><button class="ghost" id="dSelect">插入 SELECT</button><button class="ghost" id="dName">插入名稱</button>
        <button class="ghost" id="dAlter">${obj && obj.TYPE === 'VIEW' ? '編輯檢視表…' : '修改欄位…'}</button><button class="ghost" id="dTrigger">觸發程序…</button>${obj && obj.TYPE === 'VIEW' ? '' : '<button class="ghost" id="dIndex">索引…</button><button class="ghost" id="dDbml">DBML…</button><button class="ghost" id="dDump">傾印…</button>'}</div>
      <table class="grid"><thead><tr><th>#</th><th>欄位</th><th>型別</th><th>可為 NULL</th><th>說明</th></tr></thead><tbody>
      ${cols.map((/** @type {any} */ c) => `<tr><td class="rn">${c.pos}</td><td>${c.pk ? '🔑 ' : ''}${td.escape(c.name)}</td><td><code>${td.escape(c.type)}</code></td><td>${c.nullable ? 'Y' : '<b>N</b>'}</td><td class="muted">${td.escape(c.comments)}</td></tr>`).join('')}
      </tbody></table>`;
    $('#dEdit').onclick = () => openEdit({ table: qualified(name), alias: '', tail: '', binds: null });
    $('#dDdl').onclick = () => openDdl({ type: obj ? obj.TYPE : 'TABLE', name });
    $('#dTop').onclick = () => queryTop(name);
    bindObjectTools(name, !!(obj && obj.TYPE === 'VIEW'));
    $('#dName').onclick = () => { editor.setRangeText(qualified(name), editor.selectionStart, editor.selectionEnd, 'end'); editor.focus(); };
    $('#dSelect').onclick = () => {
      const colList = cols.map((/** @type {any} */ c) => (/^[A-Z][A-Z0-9_$#]*$/.test(c.name) ? c.name : `"${c.name}"`)).join(',\n       ');
      insertSql(`SELECT ${colList}\nFROM ${qualified(name)}\nWHERE 1 = 1;`);
      editor.focus();
    };
  } catch (err) {
    if (sid === ui.activeSid) showMessage('無法讀取結構', msgOf(err), true);
  }
}

$('#objList').addEventListener('click', (e) => {
  const el = /** @type {HTMLElement} */ (e.target).closest('.obj');
  if (el instanceof HTMLElement && el.dataset.name) { if (isTable(el.dataset.type)) showDescribe(el.dataset.name); else showSource(el.dataset.name, String(el.dataset.type)); }
});
$('#objList').addEventListener('dblclick', (e) => {
  const el = /** @type {HTMLElement} */ (e.target).closest('.obj');
  if (el instanceof HTMLElement && el.dataset.name && isTable(el.dataset.type)) queryTop(el.dataset.name);
});
$('#objFilter').addEventListener('input', renderObjects);
$('#objKind').addEventListener('change', renderObjects);
schemaSel.addEventListener('change', loadObjects);
$('#refreshObjects').onclick = loadObjects;
$('#ddlOpen').onclick = () => openDdl(null);

/* ───────── 側欄：已存 SQL ───────── */

/** @type {HTMLDialogElement} */ const snipDlg = $('#snipDlg');
/** @type {HTMLFormElement} */ const snipForm = $('#snipForm');

function renderSnippets() {
  const q = /** @type {HTMLInputElement} */ ($('#snipFilter')).value.trim().toLowerCase();
  const list = ui.snippets.filter((s) => !q || s.name.toLowerCase().includes(q) || s.sql.toLowerCase().includes(q));
  $('#snipList').innerHTML = list.length
    ? list.map((s) => `<div class="snip" data-id="${s.id}" title="點擊載入到編輯器">
        <div class="t"><b>${td.escape(s.name)}</b><span class="faint" style="font-size:10px">${new Date(s.updatedAt).toLocaleDateString('zh-TW')}</span><button class="danger" data-del="${s.id}">刪除</button></div>
        <pre>${td.escape(s.sql.slice(0, 200))}</pre></div>`).join('')
    : `<div class="sideEmpty">${ui.snippets.length ? '沒有符合的項目' : '還沒有儲存的 SQL<br>按「＋ 儲存目前 SQL」或 ⌘/Ctrl + S'}</div>`;
}

function openSaveSnippet() {
  if (!editor.value.trim()) { td.toast('編輯器是空的', 'warn'); return; }
  /** @type {any} */ (snipForm.elements).name.value = ui.loadedSnippet ? ui.loadedSnippet.name : '';
  snipDlg.showModal();
}

snipForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = /** @type {any} */ (snipForm.elements).name.value;
  try {
    ui.snippets = await td.invoke('saveSnippet', { name, sql: editor.value });
    ui.loadedSnippet = ui.snippets.find((s) => s.name === name.trim()) || null;
    snipDlg.close();
    renderSnippets();
    td.toast(`已儲存「${name.trim()}」`, 'success');
  } catch (err) { td.toast(msgOf(err), 'error'); }
});
$('#snipCancel').onclick = () => snipDlg.close();
$('#saveSnippet').onclick = openSaveSnippet;
$('#snipFilter').addEventListener('input', renderSnippets);

$('#snipList').addEventListener('click', async (e) => {
  const target = /** @type {HTMLElement} */ (e.target);
  const del = target.closest('button[data-del]');
  if (del instanceof HTMLElement) {
    e.stopPropagation();
    const s = ui.snippets.find((x) => x.id === del.dataset.del);
    const r = await td.dialog.message({ type: 'warning', message: `刪除「${s ? s.name : ''}」？`, buttons: ['刪除', '取消'], defaultId: 1, cancelId: 1 });
    if (r.response !== 0) return;
    ui.snippets = await td.invoke('removeSnippet', del.dataset.del);
    if (ui.loadedSnippet && ui.loadedSnippet.id === del.dataset.del) ui.loadedSnippet = null;
    renderSnippets();
    return;
  }
  const item = target.closest('.snip');
  if (!(item instanceof HTMLElement)) return;
  const s = ui.snippets.find((x) => x.id === item.dataset.id);
  if (!s) return;
  editor.value = s.sql;
  ui.loadedSnippet = s;
  editor.dispatchEvent(new Event('input'));
  editor.focus();
  setFoot(`已載入「${s.name}」`);
});

$('#openFile').onclick = async () => {
  try {
    const f = await td.invoke('openSqlFile');
    if (!f) return;
    editor.value = f.sql;
    ui.loadedSnippet = null;
    editor.dispatchEvent(new Event('input'));
    setFoot(`已開啟 ${f.path}`);
  } catch (err) { td.toast(msgOf(err), 'error'); }
};
$('#saveFile').onclick = async () => {
  const file = await td.invoke('saveSqlFile', { sql: editor.value, name: ui.loadedSnippet ? ui.loadedSnippet.name : 'query' });
  if (file) td.toast(`已儲存 ${file}`, 'success');
};

/* ───────── 歷史紀錄 ───────── */

$('#historyBtn').onclick = () => {
  const box = $('#historyList');
  box.hidden = !box.hidden;
  box.innerHTML = ui.history.length
    ? ui.history.map((h, i) => `<div data-i="${i}" title="點擊放回編輯器">${td.escape(h)}</div>`).join('')
    : '<div class="faint">尚無紀錄</div>';
};
$('#historyList').addEventListener('click', (e) => {
  const d = /** @type {HTMLElement} */ (e.target).closest('div[data-i]');
  if (!(d instanceof HTMLElement)) return;
  editor.value = `${ui.history[Number(d.dataset.i)]};\n`;
  $('#historyList').hidden = true;
  editor.focus();
});
document.addEventListener('click', (e) => {
  if (!$('#history').contains(/** @type {Node} */ (e.target))) $('#historyList').hidden = true;
});

/* ───────── 編輯器高度拖曳 ───────── */

$('#resizer').addEventListener('mousedown', (e) => {
  const wrap = $('#editorWrap');
  const startY = e.clientY;
  const startH = wrap.getBoundingClientRect().height;
  /** @param {MouseEvent} ev */
  const move = (ev) => { wrap.style.height = `${Math.max(100, startH + ev.clientY - startY)}px`; };
  const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
});

/* ───────── 啟動 ───────── */

td.on('state', (s) => applyState(s));
try { editor.value = loadSql(null) ?? localStorage.getItem('sql') ?? "-- 範例：\nSELECT SYSDATE, USER FROM DUAL;\n\n-- 參數：執行時會詢問 :prefix 的值\nSELECT table_name, num_rows FROM user_tables WHERE table_name LIKE :prefix || '%' ORDER BY table_name;\n"; } catch { /* 忽略 */ }
refresh().catch((err) => showMessage('載入失敗', msgOf(err), true));
