export const domClient = String.raw`
export const q = id => document.getElementById(id);
export const node = (tag, text, className) => {
  const el = document.createElement(tag);
  if (text != null) el.textContent = String(text);
  if (className) el.className = className;
  return el;
};
export function button(text, action, kind) {
  const el = node('button', text, kind);
  el.type = 'button';
  if (action) el.addEventListener('click', action);
  return el;
}
export function badge(text, tone) {
  const el = node('span', text, 'badge'); if (tone) el.dataset.tone = tone; return el;
}
export function notice(text, error = false) {
  const el = q('notice'); el.hidden = !text; el.textContent = text || ''; el.dataset.kind = error ? 'error' : 'ok';
}
export const pathId = id => encodeURIComponent(String(id));
export const roleLabel = { employee: '员工', leader: '领导', admin: '管理员' };
export function actionbar(...buttons) {
  const bar = node('div', null, 'actions'); bar.append(...buttons.filter(Boolean)); return bar;
}
export function dateLabel(value) {
  const date = new Date(value || '');
  return Number.isNaN(date.valueOf()) ? '' : new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }).format(date);
}
export function field(name, label, opts = {}) {
  const wrap = node('label', label);
  const input = document.createElement(opts.options ? 'select' : opts.rows ? 'textarea' : 'input');
  input.name = name;
  if (opts.options) for (const [value, title] of opts.options) { const item = node('option', title); item.value = value; input.append(item); }
  if (opts.rows) input.rows = opts.rows;
  if (opts.type) input.type = opts.type;
  if (opts.required) input.required = true;
  if (opts.maxLength) input.maxLength = opts.maxLength;
  if (opts.value != null) input.value = String(opts.value);
  if (opts.placeholder) input.placeholder = opts.placeholder;
  if (opts.accept) input.accept = opts.accept;
  if (opts.min != null) input.min = opts.min;
  if (opts.autocomplete) input.autocomplete = opts.autocomplete;
  wrap.append(input);
  return { wrap, input };
}
export async function request(path, options = {}) {
  const { body, signal, method = body === undefined ? 'GET' : 'POST' } = options;
  const form = body instanceof FormData;
  const res = await fetch(path, { credentials: 'same-origin', cache: 'no-store', method, signal,
    ...(body === undefined ? {} : form ? { body } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const result = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(result?.error?.message || '请求未完成，请重试。'), { status: res.status, code: result?.error?.code });
  return result;
}
export function formAction(form, run, signal) {
  const submit = form.querySelector('[type=submit]');
  const error = node('p', '', 'error'); error.hidden = true; error.setAttribute('role', 'alert'); form.append(error);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!submit || submit.disabled || signal?.aborted) return;
    submit.disabled = true; error.hidden = true;
    try { await run(new FormData(form)); }
    catch (problem) { if (!signal?.aborted) { error.textContent = problem.message; error.hidden = false; } }
    finally { submit.disabled = false; }
  }, { signal });
}
export function formWith(label, ...items) {
  const form = node('form', null, 'fields');
  form.append(...items.map(x => x.wrap ?? x));
  const submit = node('button', label, 'primary'); submit.type = 'submit'; form.append(submit);
  return form;
}
export function item(title, ...lines) {
  const el = node('article', null, 'item'); el.append(node('h3', title), ...lines.filter(Boolean)); return el;
}
`;
