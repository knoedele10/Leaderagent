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
const checkFile = file => { if (!file?.size) throw new Error('请选择非空文件。'); if (file.size > maxSize) throw new Error('文件不能超过 1 MiB。'); };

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
  const cards = cardsSection({ api, signal, dialogs });
  const settings = settingsSection({ api, signal });
  const grid = node('div', null, 'panel-grid');
  const materials = node('section', null, 'stack'), accounts = node('section', null, 'stack');
  const queue = [], queueBox = node('div', null, 'stack'), list = node('div', null, 'stack'), users = node('div', null, 'stack');
  const s1 = badge('Step 1/3 · 自动分类入库'), s2 = badge('Step 2/3 · 7 类认知卡蒸馏'), s3 = badge('Step 3/3 · bge-m3 向量编译');
  const stepsBar = actionbar(s1, s2, s3);
  const report = node('p', '', 'muted');
  let busy = false;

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

  function setStep(el, text, tone) { el.textContent = text; if (tone) el.dataset.tone = tone; else delete el.dataset.tone; }
  function renderQueue() {
    queueBox.replaceChildren();
    if (!queue.length) { queueBox.append(node('p', '待处理队列为空，可直接拖入文件或粘贴正文。', 'muted')); return; }
    for (const itemObj of queue) {
      const tone = itemObj.status === 'ready' ? 'good' : itemObj.status === 'failed' ? 'danger' : 'caution';
      const row = item(itemObj.name, actionbar(badge(qLabels[itemObj.status] || itemObj.status, tone)));
      if (itemObj.note) row.append(node('small', itemObj.note, 'muted'));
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
      const tooBig = file.size > maxSize;
      queue.push({ key, file, name: file.name, routeKind: 'auto', status: tooBig ? 'failed' : 'pending',
        error: tooBig ? '单文件不能超过 1 MiB。' : '', note: '' });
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
    busy = true; runBtn.disabled = true; report.textContent = '';
    let done = 0, sawKb = false;
    try {
      setStep(s1, 'Step 1/3 · 解析入库 (0/' + pending.length + ')', 'caution');
      setStep(s2, 'Step 2/3 · 等待蒸馏'); setStep(s3, 'Step 3/3 · 等待向量');
      for (const itemObj of pending) {
        itemObj.status = 'uploading'; itemObj.error = ''; renderQueue();
        try {
          const text = itemObj.content ?? await itemObj.file.text();
          const out = await api(materialsPath, { body: { name: itemObj.name, kind: itemObj.routeKind, content: text, deferSync: true } });
          itemObj.status = out.status === 'failed' ? 'failed' : 'ready';
          if (out.channel === 'knowledge_sqlite') {
            sawKb = true;
            itemObj.note = out.resolvedRoute === 'kb_rules' ? '条款规则 · ' + (out.staged || 0) + ' 条'
              : out.resolvedRoute + ' · ' + out.documentId + '@' + out.version;
          } else { itemObj.note = out.resolvedRoute || out.kind || '阶段2漏斗'; }
        } catch (err) { itemObj.status = 'failed'; itemObj.error = err.message; }
        done++; setStep(s1, 'Step 1/3 · 解析入库 (' + done + '/' + pending.length + ')', 'caution'); renderQueue();
      }
      setStep(s1, 'Step 1/3 · 入库完成', 'good');
      setStep(s2, 'Step 2/3 · 蒸馏 7 类卡…', 'caution'); setStep(s3, 'Step 3/3 · 生成 bge-m3 向量…', 'caution');
      const rebuilt = await api('/api/admin/brain/rebuild', { body: { mode: 'auto', sawKb } });
      if (signal.aborted) return;
      const sum = rebuilt.summary || {}, vecs = rebuilt.vectors?.count || 0;
      setStep(s2, 'Step 2/3 · 蒸馏 ' + (sum.cardCount || 0) + ' 卡 / ' + (sum.edgeCount || 0) + ' 边', 'good');
      setStep(s3, 'Step 3/3 · 向量 ' + vecs + ' 条', vecs > 0 ? 'good' : 'caution');
      report.textContent = '全链路完成：公开卡 ' + (sum.cardCount || 0) + ' 张 · 向量 ' + vecs + ' 条，可直接到问答页验证。';
      cards.applyData(rebuilt); await loadMaterials(); notice('语料已自动入库并完成认知蒸馏！');
    } catch (err) {
      if (!signal.aborted) { setStep(s1, 'Step 1/3 · 中断', 'danger'); notice(err.message, true); }
    } finally { busy = false; runBtn.disabled = false; renderQueue(); }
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
