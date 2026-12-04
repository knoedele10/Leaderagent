export const traceClient = String.raw`
import { actionbar, badge, button, node } from '/app/dom.js';

const phaseNames = { understanding: '理解', retrieving: '检索', gating: '核验', composing: '组织答复' };
const modeNames = { direct: '直接命中', analogical: '向量举一反三', none: '无直接卡片' };
const purposeNames = { policy: '正式制度', fact: '事实说明', case: '实战案例', mixed: '混合检索' };
const exclNames = { scope: '范围不符', condition: '条件不符', missing: '缺条件' };
const fallbackNames = { timeout: '云端超时', http_error: '云端接口报错', network_error: '云端不可用', gate_rejected: '改写未通过校验' };
const condLine = c => Object.entries(c || {}).map(([k, v]) => k + '=' + v).join(' · ');

function explainView(data) {
  const box = node('div', null, 'stack');
  if (!data.ok) { box.append(node('p', '召回透视不可用：' + (data.reason || 'disabled'), 'muted')); return box; }
  const top = actionbar(
    badge(modeNames[data.matchMode] || data.matchMode, data.matchMode === 'direct' ? 'good' : data.matchMode === 'analogical' ? 'caution' : 'danger'),
    badge('建议把握度：' + data.recommendedConfidence),
    badge(data.usedSemanticIndex ? 'bge-m3 向量已参与' : '仅规则词法召回')
  );
  box.append(top);
  if (Object.keys(data.conditions || {}).length) box.append(node('small', '判定条件：' + condLine(data.conditions), 'muted'));
  if (data.matchedArchetypes?.length) box.append(node('small', '命中母题原型：' + data.matchedArchetypes.join('、'), 'muted'));
  if (data.missingConditions?.length) box.append(node('small', '大脑缺项条件：' + data.missingConditions.join('、'), 'muted'));
  if (data.guardrailAlerts?.length) box.append(node('p', '图谱护栏告警：' + data.guardrailAlerts.map(a => a.edge_type + ' (' + a.source + '→' + a.target + ')').join('；'), 'error'));
  const all = [...(data.matchedCards || []), ...(data.matchedSkills || [])];
  if (!all.length) box.append(node('p', '未召回公开认知卡片。', 'muted'));
  for (const c of all.slice(0, 8)) {
    const s = c.match_score || {};
    const score = 'total=' + (s.total ?? 0).toFixed(2)
      + (s.cosine != null ? ' · cos=' + Number(s.cosine).toFixed(3) : '')
      + ' · lit=' + Number((s.literal ?? 0).toFixed(2)) + ' · arch=' + Number((s.archetype ?? 0).toFixed(2)) + ' · hop=' + (s.hop ?? 0);
    const card = node('div', null, 'trace-card');
    card.append(actionbar(badge(c.card_type), node('strong', c.id + ' · ' + c.title), node('small', score, 'code')),
      node('p', c.statement, 'muted'));
    box.append(card);
  }
  return box;
}

export function attachTurnTrace(container, snapshot, ctx) {
  container.replaceChildren();
  if (ctx.user.role !== 'admin' || (!snapshot?.trace?.length && !snapshot?.modelId)) return;
  const gating = [...(snapshot.trace || [])].reverse().find(s => s.phase === 'gating')?.knowledge;
  const answer = snapshot.answer || {};
  const details = node('details', null, 'trace-panel');
  const titleParts = [
    '思考与检索脉络',
    (snapshot.trace?.length || 0) + ' 阶段',
    gating?.retrievalMs != null ? gating.retrievalMs + 'ms' : '',
    snapshot.modelId || '',
  ].filter(Boolean);
  details.append(node('summary', titleParts.join(' · ')));
  const body = node('div', null, 'stack');

  const phaseRow = actionbar();
  for (const step of snapshot.trace || []) {
    phaseRow.append(badge((phaseNames[step.phase] || step.phase) + ' #' + step.stepIndex, 'good'));
  }
  if (answer.kind) phaseRow.append(badge('分流：' + answer.kind));
  if (snapshot.modelId) phaseRow.append(badge('所选模型：' + snapshot.modelId));
  body.append(phaseRow);
  const fallback = (snapshot.trace || []).find(s => s.phase === 'composing')?.knowledge?.modelFallbackReason;
  if (Object.hasOwn(fallbackNames, fallback)) body.append(badge('已回退本地：' + fallbackNames[fallback], 'caution'));

  if (gating) {
    const meta = actionbar(
      badge('检索模式：' + (gating.mode || '-')),
      gating.purpose ? badge('用途：' + (purposeNames[gating.purpose] || gating.purpose)) : null,
      gating.scenario ? badge('场景：' + gating.scenario + (gating.task ? '/' + gating.task : '')) : null,
      gating.conflict ? badge('口径冲突拦截', 'danger') : null
    );
    const counts = [
      gating.documentCount != null ? '文档命中 ' + gating.documentCount : '',
      gating.memoryCount != null ? '共享经验 ' + gating.memoryCount : '',
      '有效候选 ' + gating.candidateCount,
    ].filter(Boolean).join(' · ');
    body.append(meta, node('small', counts, 'muted'));
    if (gating.conditionKeys?.length) body.append(node('small', '已提取条件：' + gating.conditionKeys.join('、'), 'muted'));
    if (gating.missingConditions?.length) body.append(node('small', '缺失条件：' + gating.missingConditions.join('、'), 'muted'));
    const excl = Object.entries(gating.exclusions || {}).filter(([, n]) => n > 0)
      .map(([k, n]) => (exclNames[k] || k) + ' × ' + n).join(' · ');
    if (excl) body.append(node('small', '过滤拦截统计：' + excl, 'muted'));
  }
  if (answer.riskFlags?.length) {
    body.append(actionbar(...answer.riskFlags.map(r => badge('风险：' + r, 'danger'))));
  }

  if (!gating || answer.kind === 'conversation' || snapshot.status !== 'completed') {
    details.append(body); container.append(details); return;
  }
  const explainBox = node('div', null, 'stack');
  const explainBtn = button('查看本轮召回认知卡与向量得分', async () => {
    explainBtn.disabled = true;
    explainBox.replaceChildren(node('p', '正在查询本轮公开认知卡与向量召回明细…', 'muted'));
    try {
      const data = await ctx.api('/api/admin/brain/explain', {
        body: { conversationId: snapshot.conversationId, turnId: snapshot.turnId },
      });
      if (!ctx.signal.aborted) explainBox.replaceChildren(explainView(data));
    } catch (error) {
      if (!ctx.signal.aborted) explainBox.replaceChildren(node('p', error.message, 'error'));
    } finally { explainBtn.disabled = false; }
  }, 'quiet');
  body.append(actionbar(explainBtn), explainBox);
  details.append(body);
  container.append(details);
}
`;
