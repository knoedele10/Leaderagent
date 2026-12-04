export const memoryClient = String.raw`
import { actionbar, field, formAction, formWith, node, notice, pathId } from '/app/dom.js';

const root = '/api/knowledge/shared-memory';
const tokens = value => [...new Set(String(value || '').split(/[，,、;；\r\n]+/).map(token => token.trim()).filter(Boolean))];
const opt = value => String(value || '').trim();

export function memorySection({ api, signal }) {
  const wrap = node('section', null, 'stack');
  wrap.append(node('h2','共享经验'), node('p','草稿不会立即进入问答。请附上已审核的资料引用；刷新或更换浏览器时可用回执中的 ID 和版本继续操作。此页面不保存经验正文。', 'muted'));
  const columns = node('div', null, 'panel-grid');
  const receipt = node('p', '', 'code'); receipt.setAttribute('role','status'); receipt.hidden = true;
  const draft = formWith('保存草稿', field('kind','经验类型', { options: [['principle','原则'],['case','案例']] }),
    field('visibility','可见性', { options: [['private','私密 · 仅领导'],['public','公开']] }),
    field('title','标题', { required:true, maxLength:200 }),
    field('conclusion','结论', { required:true, rows:4, maxLength:4000 }),
    field('sourceCitationIds','资料引用 ID（每行一条）', { required:true, rows:3, maxLength:8060 }),
    field('applicability','适用条件（可选）', { maxLength:1000 }), field('exceptions','例外（可选）', { maxLength:1000 }),
    field('campus','校区（可选，多项用逗号分隔）', { maxLength:1800 }),
    field('format','授课形式（可选）', { options: [['','不声明'],['online','线上'],['offline','线下'],['any','不限']] }));
  const publish = formWith('确认发布', field('id','经验 ID', { required:true, maxLength:120 }),
    field('revision','草稿版本', { type:'number', min:1, required:true }));
  const withdraw = formWith('确认撤回', field('id','经验 ID', { required:true, maxLength:120 }),
    field('revision','现有版本', { type:'number', min:1, required:true }),
    field('reason','撤回原因', { required:true, maxLength:1000 }));
  const createBox = node('article', null, 'item'), manageBox = node('article', null, 'item');
  createBox.append(node('h3','起草经验'), draft);
  manageBox.append(node('h3','按回执操作'), receipt, publish, node('hr'), withdraw);
  columns.append(createBox, manageBox); wrap.append(columns);

  function operationKey() {
    let previous = '', requestId;
    return (path, body) => {
      const key = JSON.stringify([path, body]);
      if (key !== previous) { previous = key; requestId = crypto.randomUUID(); }
      return Object.assign({ requestId }, body);
    };
  }
  const draftKey = operationKey(), publishKey = operationKey(), withdrawKey = operationKey();
  function record(result) {
    if (signal.aborted) return;
    const labels = { draft:'草稿已保存', published:'已发布', withdrawn:'已撤回' };
    receipt.textContent = (labels[result.status] || result.status) + ' · ' + result.memoryId + ' · 版本 ' + result.revision;
    receipt.hidden = false;
    const old = manageBox.querySelector('[data-receipt-actions]'); if (old) old.remove();
    const copy = node('button', '复制回执', 'quiet'); copy.type = 'button';
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(receipt.textContent); notice('已复制经验 ID 和版本。'); }
      catch { notice('无法访问剪贴板，可手动复制回执。', true); }
    });
    const buttons = actionbar(copy); buttons.dataset.receiptActions = ''; receipt.after(buttons);
    if (result.status === 'draft') { publish.elements.id.value = result.memoryId; publish.elements.revision.value = result.revision; }
    if (result.status === 'published') { withdraw.elements.id.value = result.memoryId; withdraw.elements.revision.value = result.revision; }
  }
  formAction(draft, async data => {
    const sourceCitationIds = tokens(data.get('sourceCitationIds'));
    if (!sourceCitationIds.length || sourceCitationIds.length > 20) throw new Error('请填写 1–20 条资料引用。');
    const campus = tokens(data.get('campus')), format = opt(data.get('format'));
    const scope = { ...(campus.length ? { campus: { kind:'specific', names:campus } } : {}), ...(format ? { format } : {}) };
    const body = { kind: data.get('kind'), visibility: data.get('visibility'), title: opt(data.get('title')),
      conclusion: opt(data.get('conclusion')), sourceCitationIds };
    for (const key of ['applicability','exceptions']) if (opt(data.get(key))) body[key] = opt(data.get(key));
    if (Object.keys(scope).length) body.scope = scope;
    const result = await api(root + '/drafts', { body: draftKey(root + '/drafts', body) });
    record(result); draft.reset();
  }, signal);
  formAction(publish, async data => {
    const url = root + '/' + pathId(opt(data.get('id'))) + '/publish';
    if (!confirm('发布此版本？现有可见性设置将随版本生效。')) return;
    record(await api(url, { body: publishKey(url, { revision: Number(data.get('revision')) }) }));
  }, signal);
  formAction(withdraw, async data => {
    const url = root + '/' + pathId(opt(data.get('id'))) + '/withdraw';
    if (!confirm('撤回该经验？它将退出问答检索。')) return;
    record(await api(url, { body: withdrawKey(url, {
      expectedRevision: Number(data.get('revision')), reason: opt(data.get('reason')),
    }) }));
    withdraw.elements.reason.value = '';
  }, signal);
  return wrap;
}
`;
