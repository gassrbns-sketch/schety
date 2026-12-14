'use strict';
/* Общее для страницы (app.js) и service worker (sw.js): формат workouts.md и base64 для GitHub Contents API. */

const ENTRY_HEADER = /^## \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
/** Дописать запись в конец workouts.md или заменить блок с тем же заголовком. */
function upsertWorkout(md, header, body) {
  body = body.replace(/^## /gm, '\\## ');   // текст не должен разбивать файл на лишние записи
  const block = `${header}\n\n${body}\n`;
  const lines = md.split('\n');
  const at = lines.indexOf(header);
  if (at < 0) {
    const base = md.trim() ? md.replace(/\s+$/, '') : '# Описания тренировок';
    return `${base}\n\n${block}`;
  }
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) if (ENTRY_HEADER.test(lines[i])) { end = i; break; }
  const before = lines.slice(0, at).join('\n').replace(/\s+$/, '');
  const after = lines.slice(end).join('\n');
  return `${before}\n\n${block}${after ? '\n' + after : ''}`;
}

const b64encode = str => {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const b64decode = b64 => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), c => c.charCodeAt(0)));

const SYNC_TAG = 'schety-push';   // Background Sync: отправка занятий при выключенном экране
const OUTBOX_KEY = 'outbox';      // ключ в IndexedDB 'schety'/'kv': что отправить из service worker
