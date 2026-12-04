export const opsClient = String.raw`
import { actionbar, badge, button, item, node, notice, q } from '/app/dom.js';
import { adminSection } from '/app/admin.js';
import { reviewSection } from '/app/leader.js';
import { memorySection } from '/app/memory.js';

export function mountOps(ctx) {
  const { api, user, signal, dialogs } = ctx;
  const destination = q('knowledge-content');
  let epoch = 0, catalog;
  async function knowledge() {
    const pass = ++epoch;
    destination.replaceChildren(node('p', '正在加载正式知识目录…', 'muted'));
    try {
      const data = await api('/api/knowledge/catalog');
      if (signal.aborted || epoch !== pass) return;
      catalog = data; destination.replaceChildren();
      const groups = new Map();
      for (const doc of data.documents || []) {
        const group = doc.category || '其他资料';
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(doc);
      }
      if (!groups.size) destination.append(node('p', '暂无已发布资料。', 'muted'));
      const columns = node('div', null, 'panel-grid');
      for (const [category, docs] of groups) {
        const el = node('section', null, 'stack');
        el.append(node('h2', category));
        for (const doc of docs) el.append(item(doc.title, actionbar(badge(doc.version), badge(doc.kind || '资料'))));
        columns.append(el);
      }
      destination.append(columns);
      const scenarios = node('section', null, 'stack');
      scenarios.append(node('h2', '场景规则'));
      for (const rule of data.scenarios || []) {
        const copy = button('复制引用 ID', async () => {
          try { await navigator.clipboard.writeText(rule.citationId); notice('已复制引用 ID。'); }
          catch { notice('无法访问剪贴板，可选中下方引用 ID 手动复制。', true); }
        }, 'quiet');
        scenarios.append(item([rule.scenario, rule.task].filter(Boolean).join(' · '),
          node('p', [rule.title, rule.locator].filter(Boolean).join(' · '), 'muted'),
          rule.requiredConditions?.length && node('p', '所需条件：' + rule.requiredConditions.join('、')),
          node('small', rule.citationId, 'code'), actionbar(button('查看原文', () => dialogs.citation(rule.citationId)), copy)));
      }
      if (!data.scenarios?.length) scenarios.append(node('p', '暂无已配置的场景规则。', 'muted'));
      destination.append(scenarios);
    } catch (error) {
      if (signal.aborted || epoch !== pass) return;
      const message = error.status === 503 ? '当前模式未接通正式知识目录。' : error.message;
      destination.replaceChildren(node('p', message, 'error'), button('重试', knowledge));
    }
  }
  const panels = { knowledge };
  if (user.role === 'leader') {
    const review = reviewSection(ctx, memorySection(ctx));
    q('review-content').replaceChildren(review.wrap); panels.review = review.refresh;
  }
  if (user.role === 'admin') {
    const admin = adminSection(ctx);
    q('admin-content').replaceChildren(admin.wrap); panels.admin = admin.refresh;
  }
  signal.addEventListener('abort', () => {
    catalog = undefined; epoch++;
    for (const id of ['knowledge-content','review-content','admin-content']) q(id).replaceChildren();
  }, { once: true });
  return { refresh: page => panels[page]?.(), catalog: () => catalog };
}
`;
