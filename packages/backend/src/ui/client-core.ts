export const workbenchClient = String.raw`
import { button, notice, q, request, roleLabel } from '/app/dom.js';
import { mountChat } from '/app/chat.js';
import { mountDialogs } from '/app/dialogs.js';
import { mountOps } from '/app/ops.js';

const authForm = q('auth-form'), formError = q('auth-error');
const navigation = { chat: '问答', knowledge: '知识目录', review: '复盘', admin: '管理' };
const availablePages = role => ['chat', 'knowledge', ...(role === 'leader' ? ['review'] : role === 'admin' ? ['admin'] : [])];
let registering = false, session, bootEpoch = 0, page = 'chat';
function setAuthMode(register) {
  registering = register;
  q('auth-title').textContent = register ? '注册员工账号' : '登录';
  q('auth-submit').textContent = register ? '创建账号' : '登录';
  q('auth-toggle').textContent = register ? '返回登录' : '注册员工账号';
  q('name-field').hidden = !register;
  authForm.elements.displayName.required = register;
  authForm.elements.password.autocomplete = register ? 'new-password' : 'current-password';
  formError.hidden = true;
}
function endSession() {
  session?.ctrl.abort(); session = undefined; page = 'chat';
  q('top-nav').replaceChildren(); q('top-nav').hidden = true; q('account').hidden = true; q('workspace').hidden = true;
  q('identity').textContent = ''; authForm.elements.password.value = '';
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
}
function showLogin(message) {
  endSession(); q('boot').hidden = true; q('auth-panel').hidden = false;
  setAuthMode(false); notice(message || '', Boolean(message));
}
function showPage(next) {
  if (!session?.pages.includes(next)) return;
  const returningToChat = next === 'chat' && page !== next;
  page = next;
  if (returningToChat) void session.chat.refreshModels();
  for (const key of Object.keys(navigation)) q('page-' + key).hidden = key !== next;
  for (const link of q('top-nav').children) {
    if (link.dataset.page === next) link.setAttribute('aria-current','page'); else link.removeAttribute('aria-current');
  }
  void session.ops.refresh(page);
}
async function loadPreference(active) {
  const control = q('preference'), retry = q('preference-retry');
  control.disabled = true; retry.hidden = true;
  try {
    const result = await active.api('/api/me/answer-preference');
    if (session === active) control.value = result.style;
  } catch (error) {
    if (session === active) { notice(error.message, true); retry.hidden = false; }
  } finally { if (session === active) control.disabled = false; }
}
async function initialize(user) {
  endSession(); notice('');
  if (!Object.hasOwn(roleLabel, user?.role)) return showLogin('未识别当前账号角色。');
  const ctrl = new AbortController();
  const active = { user, ctrl, pages: availablePages(user.role) };
  session = active;
  const api = async (path, options = {}) => {
    try { return await request(path, Object.assign({}, options, { signal: ctrl.signal })); }
    catch (error) {
      if (error.status === 401 && session === active) { bootEpoch++; showLogin('登录已失效，请重新登录。'); }
      throw error;
    }
  };
  active.api = api;
  const ctx = { api, user, signal: ctrl.signal };
  ctx.dialogs = mountDialogs(ctx);
  active.ops = mountOps(ctx); active.chat = mountChat(ctx);
  q('auth-panel').hidden = true; q('boot').hidden = true; q('workspace').hidden = false;
  q('identity').textContent = user.displayName + ' · ' + roleLabel[user.role];
  q('account').hidden = false; q('top-nav').hidden = false;
  for (const key of active.pages) {
    const link = button(navigation[key], () => showPage(key)); link.dataset.page = key; q('top-nav').append(link);
  }
  showPage('chat'); void loadPreference(active);
  q('knowledge-state').hidden = true;
  void api('/api/health').then(health => {
    if (session !== active) return;
    const label = q('knowledge-state'); label.hidden = false;
    label.textContent = health.knowledgeMode === 'mock' ? '模拟知识库' : health.knowledgeReady ? '正式知识库已就绪' : '正式知识库待就绪';
    label.dataset.tone = health.knowledgeReady ? 'good' : 'caution';
    label.title = ({ empty_library: '尚无已审核发布资料', pilot_not_configured: '缺少试点核对清单',
      invalid_pilot_manifest: '试点清单无效', pilot_references_missing: '试点引用未通过核对' })[health.knowledgeReason] || '';
  }).catch(() => {});
  await active.chat.initialize();
}
async function boot() {
  const epoch = ++bootEpoch;
  endSession(); notice(''); q('auth-panel').hidden = true; q('boot').hidden = false;
  q('boot').setAttribute('aria-busy','true'); q('boot-retry').hidden = true;
  try {
    const data = await request('/api/auth/me');
    if (epoch === bootEpoch) await initialize(data.user);
  } catch (error) {
    if (epoch !== bootEpoch) return;
    if (error.status === 401) showLogin();
    else { q('boot').setAttribute('aria-busy','false'); q('boot-retry').hidden = false; notice(error.message, true); }
  }
}
q('boot-retry').addEventListener('click', boot);
q('auth-toggle').addEventListener('click', () => setAuthMode(!registering));
authForm.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = q('auth-submit'); if (submit.disabled) return;
  const epoch = ++bootEpoch, data = new FormData(authForm), formMode = registering;
  const body = { username: String(data.get('username') || '').trim(), password: data.get('password') };
  if (formMode) body.displayName = String(data.get('displayName') || '').trim();
  submit.disabled = true; q('auth-toggle').disabled = true; formError.hidden = true;
  try {
    const response = await request('/api/auth/' + (formMode ? 'register' : 'login'), { body });
    if (epoch === bootEpoch) { authForm.reset(); await initialize(response.user); }
  } catch (error) {
    if (epoch === bootEpoch) { formError.textContent = error.message; formError.hidden = false; }
  } finally { submit.disabled = false; q('auth-toggle').disabled = false; }
});
q('logout').addEventListener('click', async event => {
  const el = event.currentTarget; el.disabled = true;
  try { await request('/api/auth/logout', { body: {} }); bootEpoch++; showLogin(); }
  catch (error) { if (error.status === 401) showLogin(); else notice(error.message, true); }
  finally { el.disabled = false; }
});
q('preference-retry').addEventListener('click', () => { if (session) void loadPreference(session); });
q('preference').addEventListener('change', async event => {
  const active = session, control = event.currentTarget; if (!active) return;
  const style = control.value; control.disabled = true;
  try { await active.api('/api/me/answer-preference', { method: 'PUT', body: { style } }); if (session === active) notice('答复偏好已保存。'); }
  catch (error) { if (session === active) { await loadPreference(active); notice(error.message, true); } }
  finally { if (session === active) control.disabled = false; }
});
document.addEventListener('click', event => {
  const target = event.target.closest('button'); if (!target) return;
  if (target.dataset.close) q(target.dataset.close)?.close();
  if (target.dataset.refresh === page && session?.pages.includes(page)) void session.ops.refresh(page);
});
void boot();
`;
