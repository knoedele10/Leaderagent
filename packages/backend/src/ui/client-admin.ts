export const adminClient = String.raw`
import { actionbar, badge, button, dateLabel, field, formAction, formWith, item, node, notice, pathId, roleLabel } from '/app/dom.js';
import { cardsSection } from '/app/cards.js';
import { settingsSection } from '/app/settings.js';

const routeOptions = [
  ['auto', '自动判别（推荐）'], ['kb_policy', '制度规则 (KB)'], ['kb_case', '实战案例 (KB)'],
  ['kb_fact', '事实资料 (KB)'], ['kb_rules', '条款规则 JSON (KB)'],
  ['stage2_interview', '会议访谈纪要'], ['stage2_chat', '聊天记录 JSON'],
];
const materialsPath = '/api/admin/materials', usersPath = '/api/admin/users';
const statusLabels = { queued: '排队中', processing: '处理中', ready: '已处理', failed: '失败' };
const qLabels = { pending: '待分析', uploading: '入库中', ready: '已入库', failed: '失败' };
const maxSize = 1024 * 1024;
const checkFile = file => {
  if (!file?.size) throw new Error('请选择非空文件。');
  if (!/\.(md|markdown|txt|json)$/i.test(file.name)) throw new Error('只支持 .md、.markdown、.txt 或 .json 文本文件。');
  if (file.size > maxSize) throw new Error('文件不能超过 1 MiB。');
};
function checkText(text) {
  if (text.includes('\u0000') || new TextEncoder().encode(text).length > maxSize) throw new Error('需要不超过 1 MiB 的 UTF-8 文本。');
  return text;
}

async function readEntryFiles(entry, out) {
  if (entry.isFile) { await new Promise(r => entry.file(f => { out.push(f); r(); }, r)); return; }
  if (!entry.isDirectory) return;
  const reader = entry.createReader();
  while (true) {
    const chunk = await new Promise(r => reader.readEntries(r, () => r([])));
    if (!chunk.length) break;
    for (const c of chunk) await readEntryFiles(c, out);
  }
}

export function adminSection({ api, signal, user, dialogs }) {
  const wrap = node('div', null, 'stack');
  let busy = false;
  const cards = cardsSection({ api, signal, dialogs, withRebuild: async work => {
    if (busy || signal.aborted) return;
    setDistillBusy(true);
    try { await work(); } finally { setDistillBusy(false); }
  } });
  const settings = settingsSection({ api, signal });
  const grid = node('div', null, 'panel-grid');
  const materials = node('section', null, 'stack'), accounts = node('section', null, 'stack');
  const queue = [], queueBox = node('div', null, 'stack'), list = node('div', null, 'stack'), users = node('div', null, 'stack');
  const s1 = badge('Step 1/3 · 自动分类入库'), s2 = badge('Step 2/3 · 7 类认知卡蒸馏'), s3 = badge('Step 3/3 · bge-m3 向量编译');
  const stepsBar = actionbar(s1, s2, s3);
  const report = node('p', '', 'muted');

  const drop = node('div', null, 'dropzone'); drop.tabIndex = 0;
  drop.append(node('strong', '拖拽文件或文件夹到这里，或点击选择'), node('p', '支持 .md / .markdown / .txt / .json，默认自动判别分类并一键入库蒸馏。', 'muted'));
  const picker = document.createElement('input'); picker.type = 'file'; picker.multiple = true; picker.accept = '.md,.markdown,.txt,.json'; picker.hidden = true;
  const paste = document.createElement('textarea'); paste.rows = 3; paste.placeholder = '也可直接粘贴制度正文、会议口头纪要或条款规则 JSON，点下方按钮一键分析入库…';
  const runBtn = button('一键自动分析并入库（全链路蒸馏）', () => void runDistill(), 'primary');
  const clearBtn = button('清空队列', () => { queue.splice(0, queue.length, ...queue.filter(x => x.status === 'uploading')); renderQueue(); }, 'quiet');
  materials.append(node('h2', '语料一键投放'), node('p', '拖入或粘贴后点击一键分析，自动写入正式知识库、蒸馏 7 类卡片并生成向量。', 'muted'),
    drop, picker, paste, stepsBar, actionbar(runBtn, clearBtn), queueBox, report, node('h3', '最近导入记录'), list);
  accounts.append(node('h2', '账号维护'), users);
  grid.append(materials, accounts);
  wrap.append(settings.wrap, cards.wrap, grid);

  function setDistillBusy(value) {
    busy = value; runBtn.disabled = value; clearBtn.disabled = value; cards.setRebuildBusy(value);
  }
  function setStep(el, text, tone) { el.textContent = text; if (tone) el.dataset.tone = tone; else delete el.dataset.tone; }
  function renderQueue() {
    queueBox.replaceChildren();
    if (!queue.length) { queueBox.append(node('p', '待处理队列为空，可直接拖入文件或粘贴正文。', 'muted')); return; }
    for (const itemObj of queue) {
      const tone = itemObj.status === 'ready' ? 'good' : itemObj.status === 'failed' ? 'danger' : 'caution';
      const row = item(itemObj.name, actionbar(badge(qLabels[itemObj.status] || itemObj.status, tone)));
      if (itemObj.note) row.append(node('small', itemObj.note, 'muted'));
      if (itemObj.warning) row.append(node('p', itemObj.warning, 'muted'));
      if (itemObj.error) row.append(node('p', itemObj.error, 'error'));
      const sel = document.createElement('select');
      for (const [val, lbl] of routeOptions) { const o = node('option', lbl); o.value = val; sel.append(o); }
      sel.value = itemObj.routeKind; sel.disabled = itemObj.status === 'ready' || itemObj.status === 'uploading';
      sel.addEventListener('change', () => { itemObj.routeKind = sel.value; }, { signal });
      const del = button('移除', () => { const idx = queue.indexOf(itemObj); if (idx >= 0) queue.splice(idx, 1); renderQueue(); }, 'quiet');
      del.disabled = itemObj.status === 'uploading';
      row.append(actionbar(sel, del));
      queueBox.append(row);
    }
  }

  function enqueue(files) {
    for (const file of [...(files || [])]) {
      const key = file.name + ':' + file.size + ':' + file.lastModified;
      if (queue.some(x => x.key === key && x.status !== 'failed')) continue;
      let error = '';
      try { checkFile(file); } catch (issue) { error = issue.message; }
      queue.push({ key, file, name: file.name, routeKind: 'auto', status: error ? 'failed' : 'pending', error, note: '' });
    }
    renderQueue();
  }

  async function runDistill() {
    if (busy || signal.aborted) return;
    const rawText = paste.value.trim();
    if (rawText) {
      const stem = rawText.slice(0, 14).replace(/[^\u4e00-\u9fa5a-zA-Z0-9_-]+/g, '') || 'pasted-note';
      queue.push({ key: 'paste:' + Date.now(), file: null, content: rawText, name: stem + '.txt',
        routeKind: 'auto', status: 'pending', error: '', note: '粘贴文本' });
      paste.value = ''; renderQueue();
    }
    const pending = queue.filter(x => x.status === 'pending');
    if (!pending.length) return notice('请先拖入文件或粘贴语料，再点击一键分析并入库。', true);
    setDistillBusy(true); report.textContent = '';
    let done = 0, okCount = 0, sawKb = false, phase = 'upload';
    try {
      setStep(s1, 'Step 1/3 · 解析入库 (0/' + pending.length + ')', 'caution');
      setStep(s2, 'Step 2/3 · 等待蒸馏'); setStep(s3, 'Step 3/3 · 等待向量');
      for (const itemObj of pending) {
        itemObj.status = 'uploading'; itemObj.error = ''; renderQueue();
        try {
          const text = checkText(itemObj.content ?? new TextDecoder('utf-8', { fatal: true }).decode(await itemObj.file.arrayBuffer()));
          const out = await api(materialsPath, { body: { name: itemObj.name, kind: itemObj.routeKind, content: text, deferSync: true } });
          if (out.status !== 'ready') throw new Error(out.error || '该素材未入库。');
          itemObj.status = 'ready'; okCount++;
          itemObj.warning = out.error || '';
          if (out.channel === 'knowledge_sqlite') {
            sawKb = true;
            itemObj.note = out.resolvedRoute === 'kb_rules' ? '条款规则 · ' + (out.staged || 0) + ' 条'
              : out.resolvedRoute + ' · ' + out.documentId + '@' + out.version;
          } else { itemObj.note = out.resolvedRoute || out.kind || '阶段2漏斗'; }
        } catch (err) { itemObj.status = 'failed'; itemObj.error = err.message; }
        done++; setStep(s1, 'Step 1/3 · 解析入库 (' + done + '/' + pending.length + ')', 'caution'); renderQueue();
      }
      if (!okCount) {
        setStep(s1, 'Step 1/3 · 无素材入库', 'danger');
        report.textContent = '全部素材入库失败，未启动蒸馏与向量编译。';
        await loadMaterials(); return;
      }
      setStep(s1, 'Step 1/3 · 入库 ' + okCount + '/' + pending.length, okCount === pending.length ? 'good' : 'caution');
      phase = 'rebuild';
      setStep(s2, 'Step 2/3 · 蒸馏 7 类卡…', 'caution'); setStep(s3, 'Step 3/3 · 生成 bge-m3 向量…', 'caution');
      const rebuilt = await api('/api/admin/brain/rebuild', { body: { mode: 'auto', sawKb } });
      if (signal.aborted) return;
      const sum = rebuilt.summary || {}, vecs = rebuilt.vectors?.count || 0;
      setStep(s2, 'Step 2/3 · 蒸馏 ' + (sum.cardCount || 0) + ' 卡 / ' + (sum.edgeCount || 0) + ' 边', 'good');
      setStep(s3, 'Step 3/3 · 向量 ' + vecs + ' 条', vecs > 0 ? 'good' : 'caution');
      report.textContent = (okCount === pending.length ? '全链路完成' : '部分素材入库成功')
        + '：公开卡 ' + (sum.cardCount || 0) + ' 张 · 向量 ' + vecs + ' 条。';
      phase = 'refresh';
      cards.applyData(rebuilt); await loadMaterials(); notice(report.textContent);
    } catch (err) {
      if (!signal.aborted) {
        if (phase === 'upload') setStep(s1, 'Step 1/3 · 入库中断', 'danger');
        if (phase === 'rebuild') {
          setStep(s2, 'Step 2/3 · 蒸馏失败', 'danger'); setStep(s3, 'Step 3/3 · 未完成');
        }
        notice(err.message, true);
      }
    } finally { setDistillBusy(false); renderQueue(); }
  }

  drop.addEventListener('click', () => picker.click(), { signal });
  drop.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); picker.click(); } }, { signal });
  picker.addEventListener('change', () => { enqueue(picker.files); picker.value = ''; }, { signal });
  drop.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); drop.dataset.over = 'true'; } }, { signal });
  drop.addEventListener('dragleave', () => { delete drop.dataset.over; }, { signal });
  drop.addEventListener('drop', async e => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault(); delete drop.dataset.over;
    const entries = [...(e.dataTransfer.items || [])].map(i => i.webkitGetAsEntry?.()).filter(Boolean), out = [];
    for (const ent of entries) await readEntryFiles(ent, out);
    enqueue(out.length ? out : e.dataTransfer.files);
  }, { signal });
  renderQueue();

  function materialRow(row) {
    const el = item(row.name, actionbar(badge(statusLabels[row.status] || row.status, row.status === 'failed' ? 'danger' : null),
      node('small', dateLabel(row.updatedAt))));
    const url = materialsPath + '/' + pathId(row.id);
    if (row.error) el.append(node('p', row.error, 'error'));
    if (row.status === 'failed' || row.status === 'queued') {
      const details = node('details'); const form = formWith('重试处理',
        field('file', '需重传时选择原文件（可选）', { type: 'file', accept: '.md,.markdown,.txt,.json' }));
      formAction(form, async data => {
        const file = data.get('file');
        if (file?.size) { checkFile(file); data.set('kind', row.kind); }
        const latest = await api(url + '/retry', file?.size ? { body: data } : { method: 'POST' });
        if (latest.status === 'failed') notice(latest.error || '资料处理失败。', true); else notice('已重试处理。');
        await loadMaterials();
      }, signal);
      details.append(node('summary', '重试'), form); el.append(details);
    }
    if (row.status !== 'processing') el.append(button('删除资料记录', async event => {
      if (!confirm('删除这条上传记录？已发布的知识不会因此撤回。')) return;
      const target = event.currentTarget; target.disabled = true;
      try { await api(url, { method: 'DELETE' }); await loadMaterials(); }
      catch (error) { if (!signal.aborted) notice(error.message, true); }
      finally { target.disabled = false; }
    }, 'danger'));
    return el;
  }

  function userRow(row) {
    const status = row.status === 'active' ? '启用' : '停用';
    const el = item(row.displayName || row.username, actionbar(badge(roleLabel[row.role] || row.role), badge(status), node('small', row.username)));
    const url = usersPath + '/' + pathId(row.id);
    if (row.id !== user.id) {
      el.append(button(row.status === 'active' ? '停用账号' : '启用账号', async event => {
        const target = event.currentTarget; target.disabled = true;
        try { await api(url, { method: 'PATCH', body: { status: row.status === 'active' ? 'disabled' : 'active' } }); await loadUsers(); }
        catch (error) { if (!signal.aborted) notice(error.message, true); }
        finally { target.disabled = false; }
      }));
    }
    const details = node('details');
    const reset = formWith('保存新密码', field('newPassword', '新密码', { type: 'password', required: true, maxLength: 128, autocomplete: 'new-password' }));
    reset.elements.newPassword.minLength = 6;
    formAction(reset, async data => {
      await api(url + '/reset-password', { body: { newPassword: data.get('newPassword') } });
      reset.reset(); details.open = false; notice('密码已重置，原会话已失效。');
    }, signal);
    details.append(node('summary', '重置密码'), reset); el.append(details); return el;
  }

  function loader(target, path, fieldName, empty, render) {
    let epoch = 0;
    return async function load() {
      const version = ++epoch; target.replaceChildren(node('p', '正在加载…', 'muted'));
      try {
        const result = await api(path);
        if (signal.aborted || version !== epoch) return;
        const rows = (result[fieldName] || []).map(render);
        target.replaceChildren(...(rows.length ? rows : [node('p', empty, 'muted')]));
      } catch (error) { if (!signal.aborted && version === epoch) target.replaceChildren(node('p', error.message, 'error'), button('重试', load)); }
    };
  }
  const loadMaterials = loader(list, materialsPath, 'materials', '暂无资料记录。', materialRow);
  const loadUsers = loader(users, usersPath, 'users', '暂无账号。', userRow);
  return { wrap, refresh: () => Promise.all([settings.refresh(), cards.refresh(), loadMaterials(), loadUsers()]) };
}
`;
