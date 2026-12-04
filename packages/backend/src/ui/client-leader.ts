export const leaderClient = String.raw`
import { actionbar, badge, button, dateLabel, field, formAction, formWith, item, node, notice, pathId } from '/app/dom.js';

function reviewItem(row, ctx, refresh) {
  const { api, signal, dialogs } = ctx;
  const view = item(row.question, node('p', [row.askerName, dateLabel(row.createdAt)].filter(Boolean).join(' · '), 'muted'),
    node('p', row.twinReply, 'source-text'), row.feedbackReason && node('p', '反馈：' + row.feedbackReason));
  const controls = actionbar(badge(({ pending: '待复盘', confirmed: '已确认', corrected: '已纠偏' })[row.status] || row.status));
  for (const mark of row.triggers || []) controls.append(badge(({ high_risk: '高风险', low_confidence: '把握度低', employee_feedback: '员工反馈' })[mark] || mark));
  for (const cite of row.citations || []) controls.append(button(cite.title, () => dialogs.citation(cite.citationId), 'citation'));
  view.append(controls);
  if (row.status !== 'pending') return view;
  const url = '/api/review/queue/' + pathId(row.id);
  const confirm = button('确认无误', async event => {
    const el = event.currentTarget; el.disabled = true;
    try { await api(url, { body: { action: 'confirm' } }); await refresh(); }
    catch (error) { if (!signal.aborted) notice(error.message, true); }
    finally { el.disabled = false; }
  });
  const form = formWith('提交纠偏', field('correctedConclusion', '纠偏结论', { rows: 3, required: true, maxLength: 2000 }),
    field('rationale', '理由（可选）', { maxLength: 1000 }), field('conditionsNote', '适用条件（可选）', { maxLength: 500 }));
  formAction(form, async data => {
    const body = { action: 'correct', correctedConclusion: String(data.get('correctedConclusion')).trim() };
    for (const key of ['rationale', 'conditionsNote']) { const value = String(data.get(key) || '').trim(); if (value) body[key] = value; }
    const result = await api(url, { body });
    if (signal.aborted) return;
    notice(result.status === 'pending' ? '已记录纠偏，待轻问裁决后发布。' : '纠偏已发布。'); await refresh();
  }, signal);
  const details = node('details'); details.append(node('summary', '填写纠偏'), form);
  view.append(actionbar(confirm), details); return view;
}

function whisperItem(row, ctx, refresh) {
  const { api, signal } = ctx;
  const view = item(row.question, actionbar(badge(row.triggerLabel), badge(row.status === 'deferred' ? '稍后处理' : '待裁决', 'caution')));
  const url = '/api/review/whispers/' + pathId(row.id);
  const options = (row.options || []).filter(text => text !== '不适用' && text !== 'dismiss');
  if (options.length) {
    const form = formWith('确认选择', field('selectedOption', '裁决方式', { options: options.map(value => [value, value]) }));
    formAction(form, async data => {
      await api(url, { body: { action: 'confirm', selectedOption: data.get('selectedOption') } }); await refresh();
    }, signal);
    view.append(form);
  }
  const edit = formWith('提交修订', field('answerText', '修订内容', { required: true, rows: 3, maxLength: 600 }));
  formAction(edit, async data => {
    await api(url, { body: { action: 'amend', answerText: String(data.get('answerText')).trim() } }); await refresh();
  }, signal);
  const extra = node('details'); extra.append(node('summary','修订'), edit); view.append(extra);
  function quick(label, action) {
    return button(label, async event => {
      const el = event.currentTarget; el.disabled = true;
      try { await api(url, { body: { action } }); await refresh(); }
      catch (error) { if (!signal.aborted) notice(error.message, true); }
      finally { el.disabled = false; }
    });
  }
  view.append(actionbar(quick('不适用', 'not_applicable'), quick('稍后', 'later')));
  return view;
}

export function reviewSection(ctx, manager) {
  const wrap = node('div', null, 'stack');
  const grid = node('div', null, 'panel-grid'), queue = node('div', null, 'stack'), whispers = node('div', null, 'stack');
  const left = node('section'), right = node('section'); left.append(node('h2','复盘队列'), queue); right.append(node('h2','待裁轻问'), whispers);
  grid.append(left, right); wrap.append(grid); if (manager) wrap.append(manager);
  const { api, signal } = ctx;
  let epoch = 0;
  async function refresh() {
    const version = ++epoch;
    async function fill(box, path, display, empty) {
      box.replaceChildren(node('p', '正在加载…', 'muted'));
      try {
        const result = await api(path);
        if (signal.aborted || version !== epoch) return;
        const entries = (result.items || []).map(x => display(x, ctx, refresh));
        box.replaceChildren(...(entries.length ? entries : [node('p', empty, 'muted')]));
      } catch (error) {
        if (!signal.aborted && version === epoch) box.replaceChildren(node('p', error.message, 'error'), button('重试', refresh));
      }
    }
    await Promise.all([fill(queue, '/api/review/queue', reviewItem, '暂无复盘记录。'),
      fill(whispers, '/api/review/whispers', whisperItem, '暂无待裁轻问。')]);
  }
  return { wrap, refresh };
}
`;
