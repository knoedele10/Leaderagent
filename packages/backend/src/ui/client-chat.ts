export const chatClient = String.raw`
import { actionbar, badge, button, node, notice, pathId, q } from '/app/dom.js';
import { followRun } from '/app/stream.js';
import { attachTurnTrace } from '/app/trace.js';

const phases = [['understanding','理解'], ['retrieving','检索'], ['gating','核验'], ['composing','组织答复']];
const examples = ['试听想改期，应该先核对哪些信息？', '家长问退费如何核算，要先确认哪些事实？', '转岗交接时，怎样避免让对方重复说明同一件事？'];
const confidenceLabels = { high: ['有直接依据','good'], medium: ['参考建议','caution'], low: ['待核实','danger'] };
const segment = id => '/api/conversations/' + pathId(id);
const firstRun = turn => turn.run && turn.run.status === 'running';

export function mountChat({ api, user, signal, dialogs }) {
  const ctx = { api, user, signal, dialogs };
  const input = q('question'), send = q('send'), turns = q('turns'), list = q('conversation-list');
  const title = q('conversation-title'), trace = q('trace'), status = q('chat-status');
  const model = q('chat-model'), modelField = q('chat-model-field');
  modelField.hidden = true; model.replaceChildren();
  let modelLoad = 0, catalogKey;
  const admin = user.role === 'admin';
  let current, details, conversationRows = [], generation = 0, closeWatch = () => {}, pending, busy = false;
  let composerError = false;
  const views = new Map();
  function setStatus(text, error = false) {
    status.textContent = text || ''; status.classList.toggle('error', error);
  }
  function setBusy(value) {
    busy = value; send.disabled = value; input.readOnly = value; model.disabled = value;
  }
  function renderTrace(snapshot) {
    trace.hidden = !admin || !snapshot?.trace?.length;
    trace.replaceChildren();
    if (trace.hidden) return;
    const done = new Set(snapshot.trace.map(step => step.phase));
    for (const [phase, label] of phases) trace.append(badge(label, done.has(phase) ? 'good' : null));
  }
  function renderList() {
    list.replaceChildren();
    if (!conversationRows.length) list.append(node('p', '还没有会话。', 'muted'));
    for (const row of conversationRows) {
      const select = button(row.title || '新会话', () => { if (row.id !== current) void open(row.id); });
      select.setAttribute('aria-current', String(row.id === current)); list.append(select);
    }
  }
  async function loadList() {
    const data = await api('/api/conversations');
    if (signal.aborted) return;
    conversationRows = (data.conversations || []).filter(row => row.mode === 'ask'); renderList();
  }
  async function loadModels(invalidateOnError = false) {
    const epoch = ++modelLoad;
    try {
      const catalog = await api('/api/workbench/models');
      if (signal.aborted || epoch !== modelLoad) return;
      const options = Array.isArray(catalog.models) ? catalog.models : [];
      const key = JSON.stringify(options.map(item => [item.id, item.label]));
      const selected = options.find(item => item.id === model.value) || options.find(item => item.id === catalog.defaultModelId) || options[0];
      if (key !== catalogKey) {
        model.replaceChildren(...options.map(item => { const option = node('option', item.label || item.id); option.value = item.id; return option; }));
        catalogKey = key;
      }
      if (model.value !== (selected?.id || '')) model.value = selected?.id || '';
      modelField.hidden = !options.length;
    } catch {
      if (invalidateOnError && epoch === modelLoad && !signal.aborted) {
        catalogKey = undefined; model.value = ''; modelField.hidden = true;
      }
    }
  }
  async function copy(text, anchor) {
    try { await navigator.clipboard.writeText(text); anchor.textContent = '已复制'; }
    catch { notice('无法访问剪贴板，可选中答复文本手动复制。', true); }
  }
  function updateTurn(view, snapshot) {
    const { article, content, meta, clarifyBar, extras, traceBox } = view;
    content.textContent = snapshot.text || (snapshot.status === 'running' ? '正在准备答复…' : '');
    content.classList.toggle('streaming', snapshot.status === 'running');
    article.setAttribute('aria-busy', String(snapshot.status === 'running'));
    const traceKey = (snapshot.status || '') + ':' + (snapshot.trace?.length || 0) + ':' + (snapshot.modelId || '') + ':' + (snapshot.answer?.id || '');
    if (admin && view.traceKey !== traceKey) { view.traceKey = traceKey; attachTurnTrace(traceBox, snapshot, ctx); }
    if (snapshot.status === 'running') return;
    meta.replaceChildren(); extras.replaceChildren(); clarifyBar.replaceChildren(); clarifyBar.hidden = true;
    if (snapshot.status === 'failed') {
      meta.append(badge('生成失败', 'danger'));
      extras.append(node('p', snapshot.error?.message || '本次回答没有完成。', 'error'),
        button('一键重试', () => void retry(snapshot.id)));
      return;
    }
    const answer = snapshot.answer;
    if (!answer) return;
    const justClarifying = answer.kind === 'needs_more_info' && !answer.pendingLeaderConfirm
      && !answer.riskFlags?.length && !answer.citations?.length;
    const label = answer.kind === 'conversation' || justClarifying ? null : confidenceLabels[answer.confidence];
    if (label) meta.append(badge(...label));
    if (answer.pendingLeaderConfirm) meta.append(badge('待领导确认', 'danger'));
    for (const option of answer.clarifications || []) {
      if (!option.fill) continue;
      clarifyBar.append(button(option.label || '补充信息', () => {
        if (/[：:]\s*$/u.test(option.fill)) { input.value = option.fill; input.focus(); }
        else void submit(option.fill);
      }));
      clarifyBar.hidden = false;
    }
    for (const cite of answer.citations || []) {
      if (cite.visibility !== 'private' || user.role === 'leader') {
        extras.append(button(cite.title || '原文引用', () => void dialogs.citation(cite.citationId), 'citation'));
      }
    }
    const report = button(dialogs.submitted.has(answer.id) ? '已反馈 · 修改' : '纠错反馈', () => dialogs.report(answer.id), 'quiet');
    view.answerId = answer.id; view.report = report;
    extras.append(button('复制答复', event => void copy(snapshot.text || answer.conclusion, event.currentTarget), 'quiet'), report);
  }
  function render() {
    turns.replaceChildren(); views.clear(); renderTrace(null); title.textContent = details?.title || '新会话';
    if (!details?.turns?.length) {
      const empty = node('div', null, 'turn');
      empty.append(node('h2','从一个问题开始'), node('p','可选下方示例，也可在底部写下具体情况。','muted'));
      const tips = node('div', null, 'examples');
      for (const query of examples) tips.append(button(query, () => { input.value = query; input.focus(); }));
      empty.append(tips); turns.append(empty); return;
    }
    for (const turn of details.turns) {
      const article = node('article', null, 'turn'); article.dataset.role = turn.role;
      const label = node('p', turn.role === 'twin' ? 'Leader 分身' : '你', 'turn-label');
      const meta = node('div', null, 'turn-status'), content = node('p', turn.content, 'turn-text');
      const clarifyBar = actionbar(), extras = actionbar(), traceBox = node('div');
      clarifyBar.hidden = true;
      clarifyBar.setAttribute('role', 'group'); clarifyBar.setAttribute('aria-label', '补充问题');
      article.append(label, meta, content, clarifyBar, extras, traceBox); turns.append(article);
      const view = { article, content, meta, clarifyBar, extras, traceBox }; views.set(turn.id, view);
      if (turn.run) updateTurn(view, turn.run);
    }
    renderTrace([...details.turns].reverse().find(turn => turn.run)?.run);
  }
  function watch(snapshot, epoch) {
    closeWatch(); setBusy(true); setStatus('正在生成答复…');
    closeWatch = followRun(snapshot.id, { request: api, signal, admin, connection: text => setStatus(text),
      update(next, ended) {
        if (epoch !== generation || signal.aborted) return;
        const view = views.get(next.turnId);
        if (view) {
          const wasNearBottom = view.article.getBoundingClientRect().bottom <= innerHeight + 90;
          updateTurn(view, next);
          if (wasNearBottom && next.status === 'running') view.article.scrollIntoView({ block: 'nearest' });
        }
        renderTrace(next);
        if (ended) { setBusy(false); setStatus(''); void loadList().catch(() => {}); }
      },
      stalled(message) {
        if (epoch !== generation || signal.aborted) return;
        setBusy(false); setStatus(message, true);
        status.append(document.createTextNode(' '), button('查看运行状态', () => void open(current)));
      },
    });
  }
  async function open(id) {
    if (!id || signal.aborted) return;
    const epoch = ++generation; closeWatch(); current = id; details = null; setBusy(true);
    renderList(); turns.replaceChildren(node('p', '正在加载会话…', 'muted')); renderTrace(null);
    try {
      const next = await api(segment(id));
      if (epoch !== generation || signal.aborted) return;
      details = next; render();
      const running = details.turns.find(firstRun)?.run;
      if (running) watch(running, epoch); else { setBusy(false); setStatus(''); }
    } catch (error) {
      if (epoch !== generation || signal.aborted) return;
      current = null; setBusy(false); renderList(); setStatus(error.message, true);
      turns.replaceChildren(button('重新加载会话', () => void open(id)));
    }
  }
  async function create() {
    if (signal.aborted) return;
    const createBtn = q('new-conversation'); if (createBtn.disabled) return;
    createBtn.disabled = true;
    try {
      const row = await api('/api/conversations', { body: { id: crypto.randomUUID(), mode: 'ask' } });
      await loadList(); await open(row.id);
    } catch (error) { if (!signal.aborted) setStatus(error.message, true); }
    finally { createBtn.disabled = false; }
  }
  async function submit(value) {
    const text = String(value).trim();
    if (!text || !current || busy || signal.aborted) return;
    const id = current, epoch = generation, modelId = modelField.hidden ? '' : model.value;
    const op = pending?.id === id && pending?.text === text && pending?.modelId === modelId
      ? pending : { id, text, modelId, key: crypto.randomUUID() };
    pending = op; input.value = text; setBusy(true); setStatus('正在发送…'); composerError = false;
    try {
      await api(segment(id) + '/messages', { body: { requestId: op.key, content: text, ...(op.modelId ? { modelId: op.modelId } : {}) } });
      if (signal.aborted || epoch !== generation) return;
      pending = undefined; input.value = ''; await open(id);
    } catch (error) {
      if (op.modelId && error.status === 400 && !signal.aborted && epoch === generation) await loadModels(true);
      if (!signal.aborted && epoch === generation) { composerError = true; setBusy(false); setStatus(error.message, true); }
    }
  }
  async function retry(id) {
    if (busy || signal.aborted) return;
    const epoch = generation; setBusy(true); setStatus('正在重试…');
    try {
      await api('/api/runs/' + pathId(id) + '/retry', { body: {} });
      if (!signal.aborted && epoch === generation) await open(current);
    } catch (error) {
      if (!signal.aborted && epoch === generation) { setBusy(false); setStatus(error.message, true); }
    }
  }
  document.addEventListener('leader-models-changed', () => void loadModels(), { signal });
  q('new-conversation').addEventListener('click', () => void create(), { signal });
  q('history-toggle').addEventListener('click', event => {
    const element = event.currentTarget;
    element.setAttribute('aria-expanded', String(element.getAttribute('aria-expanded') !== 'true'));
  }, { signal });
  q('chat-form').addEventListener('submit', event => { event.preventDefault(); void submit(input.value); }, { signal });
  input.addEventListener('input', () => { if (composerError) { composerError = false; setStatus(''); } }, { signal });
  document.addEventListener('leader-feedback', event => {
    for (const view of views.values()) if (view.answerId === event.detail) view.report.textContent = '已反馈 · 修改';
  }, { signal });
  signal.addEventListener('abort', () => {
    generation++; closeWatch(); pending = undefined; views.clear(); input.value = ''; setBusy(false); renderTrace(null);
    turns.replaceChildren(); list.replaceChildren(); setStatus('');
  }, { once: true });
  return { refreshModels: () => loadModels(), async initialize() {
    list.replaceChildren(node('p', '正在加载会话…', 'muted'));
    void loadModels();
    try { await loadList(); if (conversationRows.length) await open(conversationRows[0].id); else await create(); }
    catch (error) { if (!signal.aborted) list.replaceChildren(node('p', error.message, 'error'), button('重载会话', () => void this.initialize())); }
  } };
}
`;
