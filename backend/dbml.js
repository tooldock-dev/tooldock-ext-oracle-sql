'use strict';
/** 資料表結構 → DBML（https://dbml.dbdiagram.io），可貼到 dbdiagram.io 或用 dbml-cli 轉換 */

const name = (/** @type {string} */ s) => `"${String(s).replace(/"/g, '')}"`;

/** 說明文字：單行用 '…'，多行用 '''…''' @param {string} s */
function note(s) {
  const t = String(s).replace(/\r\n?/g, '\n').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return t.includes('\n') ? `'''${t}'''` : `'${t}'`;
}

/** 型別：括號前含空白的（TIMESTAMP(6) WITH TIME ZONE）要加雙引號 @param {string} t */
const type = (t) => (/^[A-Za-z_]\w*(\(\d+(,\d+)?\))?$/.test(t) ? t : name(t));

/** 預設值：數字、字串直接寫，其他當成運算式 @param {string} d */
function defaultValue(d) {
  const s = d.trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  const q = /^'((?:[^']|'')*)'$/.exec(s);
  if (q && !/[\r\n]/.test(s)) return note(q[1].replace(/''/g, "'"));
  return `\`${s.replace(/`/g, "'").replace(/\s+/g, ' ')}\``;
}

/** @param {string[]} cols */
const colList = (cols) => (cols.length === 1 ? name(cols[0]) : `(${cols.map(name).join(', ')})`);

/**
 * @param {{ title?: string, schemaPrefix?: boolean, tables: {
 *   owner: string, name: string, comment?: string,
 *   columns: { name: string, type: string, nullable: boolean, default?: string, comment?: string, identity?: boolean }[],
 *   pk: string[], uniques: { name: string, columns: string[] }[], indexes: { name: string, unique: boolean, columns: string[] }[],
 *   fks: { name: string, columns: string[], refOwner: string, refTable: string, refColumns: string[], deleteRule?: string }[] }[] }} model
 */
function toDbml(model) {
  const full = (/** @type {string} */ o, /** @type {string} */ t) => (model.schemaPrefix ? `${name(o)}.${name(t)}` : name(t));
  const included = new Set(model.tables.map((t) => `${t.owner}.${t.name}`));
  const out = [];
  const skipped = [];
  if (model.title) out.push(`Project ${name(model.title)} {\n  database_type: 'Oracle'\n}`);
  for (const t of model.tables) {
    const lines = t.columns.map((c) => {
      const s = [];
      if (t.pk.length === 1 && t.pk[0] === c.name) s.push('pk');
      if (c.identity) s.push('increment');
      if (!c.nullable) s.push('not null');
      if (t.uniques.some((u) => u.columns.length === 1 && u.columns[0] === c.name)) s.push('unique');
      if (c.default && !c.identity) s.push(`default: ${defaultValue(c.default)}`);
      if (c.comment) s.push(`note: ${note(c.comment)}`);
      return `  ${name(c.name)} ${type(c.type)}${s.length ? ` [${s.join(', ')}]` : ''}`;
    });
    const idx = [];
    if (t.pk.length > 1) idx.push(`    ${colList(t.pk)} [pk]`);
    for (const u of t.uniques) if (u.columns.length > 1) idx.push(`    ${colList(u.columns)} [unique, name: ${note(u.name)}]`);
    for (const i of t.indexes) idx.push(`    ${colList(i.columns)} [${i.unique ? 'unique, ' : ''}name: ${note(i.name)}]`);
    if (idx.length) lines.push('', '  indexes {', ...idx, '  }');
    if (t.comment) lines.push('', `  Note: ${note(t.comment)}`);
    out.push(`Table ${full(t.owner, t.name)} {\n${lines.join('\n')}\n}`);
  }
  for (const t of model.tables) {
    for (const f of t.fks) {
      if (!included.has(`${f.refOwner}.${f.refTable}`)) { skipped.push(`${t.name}.${f.name} → ${f.refTable}`); continue; }
      // 外鍵欄位本身就是主鍵或唯一鍵時是一對一
      const same = (/** @type {string[]} */ a) => a.length === f.columns.length && a.every((c) => f.columns.includes(c));
      const rel = same(t.pk) || t.uniques.some((u) => same(u.columns)) ? '-' : '>';
      const rule = f.deleteRule === 'CASCADE' ? ' [delete: cascade]' : f.deleteRule === 'SET NULL' ? ' [delete: set null]' : '';
      out.push(`Ref ${name(f.name)}: ${full(t.owner, t.name)}.${colList(f.columns)} ${rel} ${full(f.refOwner, f.refTable)}.${colList(f.refColumns)}${rule}`);
    }
  }
  return { dbml: `${out.join('\n\n')}\n`, skipped };
}

module.exports = { toDbml };
