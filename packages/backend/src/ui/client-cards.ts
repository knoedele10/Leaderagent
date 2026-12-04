export const cardsClient = String.raw`
import { actionbar, badge, button, node, notice } from '/app/dom.js';

const TYPE_LABELS = {
  all: '全部', policy_rule: '制度规则', case_summary: '实战案例', judgment: '判断原则',
  framework: '思维框架', skill: '技能打法', style: '风格档案', entity: '实体节点',
};

export function cardsSection({ api, signal, dialogs, withRebuild = work => work() }) {
  const wrap = node('section', null, 'stack');
  const kpis = node('div', null, 'kpi-grid'), filters = node('div', null, 'pill-bar');
  const list = node('div', null, 'stack');
  const search = node('input'); search.type = 'search'; search.placeholder = '按标题、场景、母题或判断正文筛选公开认知卡…';
  let data, activeType = 'all', epoch = 0;

  const rebuildBtn = button('重编图谱与 bge-m3 向量', () => withRebuild(async () => {
    rebuildBtn.disabled = true;
    try {
      const next = await api('/api/admin/brain/rebuild', { body: { mode: 'auto' } });
      if (!signal.aborted) { applyData(next); notice('图谱、公开认知卡与向量索引已更新。'); }
    } catch (error) { if (!signal.aborted) notice(error.message, true); }
    finally { rebuildBtn.disabled = false; }
  }));

  const head = node('div', null, 'section-head');
  const titleBox = node('div', null, 'stack');
  titleBox.append(node('h2', '生成的 7 类认知卡片与图谱总览'), node('p', '仅展示已确认的公开认知卡，私密判断卡与私密出处已隔离。', 'muted'));
  head.append(titleBox, actionbar(rebuildBtn));
  wrap.append(head, kpis, filters, search, list);

  function kpi(title, value, tone) {
    const el = node('div', null, 'kpi-box');
    el.append(node('small', title, 'muted'), node('strong', value), tone ? badge(tone) : null);
    return el;
  }

  function renderCards() {
    list.replaceChildren();
    if (!data?.enabled) { list.append(node('p', '分析大脑当前未启用。', 'muted')); return; }
    const q = search.value.trim().toLowerCase();
    const filtered = (data.cards || []).filter(c => (activeType === 'all' || c.card_type === activeType)
      && (!q || [c.id, c.title, c.statement, ...(c.tags?.topics || []), ...(c.tags?.scenes || []), ...(c.tags?.archetypes || [])]
        .join(' ').toLowerCase().includes(q)));
    if (!filtered.length) {
      list.append(node('p', data.cards?.length ? '没有匹配筛选条件的卡片。' : '尚无生成的公开认知卡，请在下方一键投放语料。', 'muted'));
      return;
    }

    if (filtered.length > 80) list.append(node('p', '仅展示前 80 张，请缩小筛选范围查看其余 ' + (filtered.length - 80) + ' 张。', 'muted'));
    for (const c of filtered.slice(0, 80)) {
      const card = node('details', null, 'item');
      card.append(node('summary', '[' + (TYPE_LABELS[c.card_type] || c.card_type) + '] ' + c.id + ' · ' + c.title));
      const body = node('div', null, 'stack');
      const tags = actionbar(badge(TYPE_LABELS[c.card_type] || c.card_type, 'good'), badge('把握度 ' + (c.confidence ?? '-')));
      for (const t of c.tags?.topics || []) tags.append(badge(t));
      for (const a of c.tags?.archetypes || []) tags.append(badge('母题:' + a, 'caution'));
      for (const r of c.tags?.risks || []) tags.append(badge('风险:' + r, 'danger'));
      body.append(tags, node('p', '核心判断：' + c.statement, 'source-text'));
      if (c.cue) body.append(node('p', '触发条件：' + c.cue, 'muted'));
      if (c.steps?.length) body.append(node('p', '执行步骤：' + c.steps.map((s, i) => (i + 1) + '. ' + s).join('  '), 'muted'));
      const condKeys = Object.keys(c.conditions || {});
      if (condKeys.length || c.boundary_note) {
        body.append(node('small', [condKeys.length ? '条件=' + JSON.stringify(c.conditions) : '', c.boundary_note ? '边界：' + c.boundary_note : ''].filter(Boolean).join(' · '), 'muted'));
      }
      if (c.kb_citation_ids?.length) {
        body.append(actionbar(...c.kb_citation_ids.slice(0, 4).map(cid => button('查看引用：' + cid, () => void dialogs.citation(cid), 'citation'))));
      }
      card.append(body);
      list.append(card);
    }
  }

  function applyData(next) {
    data = next;
    const sum = data?.summary || {};
    const vec = data?.vectors || {};
    kpis.replaceChildren(
      kpi('公开认知卡', (sum.cardCount ?? 0) + ' 张', data?.extractorMode || ''),
      kpi('正式锚点', (sum.kbRecordCount ?? 0) + ' 条', data?.artifactsVersion || ''),
      kpi('图谱点 / 边', (sum.nodeCount ?? 0) + ' / ' + (sum.edgeCount ?? 0)),
      kpi('bge-m3 向量', (vec.count ?? 0) + ' 条', vec.embeddingMode || 'disabled')
    );
    const previousFocus = filters.contains(document.activeElement) ? document.activeElement?.dataset.cardType : undefined;
    filters.replaceChildren();
    const counts = data?.typeCounts || {};
    for (const [key, label] of Object.entries(TYPE_LABELS)) {
      const n = key === 'all' ? (sum.cardCount ?? 0) : (counts[key] ?? 0);
      const select = button(label + ' (' + n + ')', () => { activeType = key; applyData(data); }, key === activeType ? 'primary' : 'quiet');
      select.dataset.cardType = key; filters.append(select);
      if (previousFocus === key) select.focus();
    }
    renderCards();
  }

  search.addEventListener('input', renderCards, { signal });
  async function refresh() {
    const pass = ++epoch;
    kpis.replaceChildren(node('p', '正在加载认知卡片总览…', 'muted'));
    try {
      const next = await api('/api/admin/brain');
      if (!signal.aborted && pass === epoch) applyData(next);
    } catch (error) {
      if (!signal.aborted && pass === epoch) kpis.replaceChildren(node('p', error.message, 'error'), button('重试', refresh));
    }
  }
  return { wrap, refresh, applyData, setRebuildBusy: value => { rebuildBtn.disabled = value; } };
}
`;
