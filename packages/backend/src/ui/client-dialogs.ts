export const dialogClient = String.raw`
import { node, q, button, pathId, notice } from '/app/dom.js';

export function mountDialogs({ api, signal }) {
  const drafts = new Map(), submitted = new Set();
  const feedback = q('feedback-dialog'), reference = q('citation-dialog'), field = q('feedback-reason');
  let selectedAnswer, citeEpoch = 0;
  function open(dialog) { if (!dialog.open) dialog.showModal(); }
  async function citation(id) {
    const epoch = ++citeEpoch;
    const box = q('citation-content'); box.replaceChildren(node('p', '正在加载原文…', 'muted'));
    q('citation-title').textContent = '引用原文'; open(reference);
    try {
      const detail = await api('/api/citations/' + pathId(id));
      if (signal.aborted || epoch !== citeEpoch || !reference.open) return;
      q('citation-title').textContent = detail.title || '引用原文';
      const notes = [detail.kind, detail.version, detail.locator, detail.source].filter(Boolean).join(' · ');
      box.replaceChildren(node('p', notes, 'muted'), node('pre', detail.content || '没有可展示的正文。', 'source-text'));
      if (detail.applicability) box.append(node('p', '适用：' + detail.applicability));
      if (detail.exceptions) box.append(node('p', '例外：' + detail.exceptions));
      for (const source of detail.sourceCitationIds || []) box.append(button('查看来源：' + source, () => citation(source), 'citation'));
    } catch (error) {
      if (signal.aborted || epoch !== citeEpoch) return;
      const message = error.status === 403 ? '这条引用是私密资料，当前账号无权查看。'
        : error.status === 404 ? '这条引用已撤回或不可用。请以现行资料为准。' : error.message;
      box.replaceChildren(node('p', message, 'error'));
    }
  }
  function report(id) {
    selectedAnswer = id; field.value = drafts.get(id) || '';
    q('feedback-error').hidden = true; open(feedback); field.focus();
  }
  field.addEventListener('input', () => { if (selectedAnswer) drafts.set(selectedAnswer, field.value); }, { signal });
  q('feedback-form').addEventListener('submit', async event => {
    event.preventDefault(); const id = selectedAnswer;
    const submit = event.currentTarget.querySelector('[type=submit]');
    if (!id || submit.disabled) return;
    submit.disabled = true;
    const message = q('feedback-error'); message.hidden = true;
    try {
      await api('/api/answers/' + pathId(id) + '/feedback', { body: { reason: field.value.trim() } });
      if (signal.aborted) return;
      submitted.add(id); if (id === selectedAnswer) feedback.close(); notice('已送交领导复盘。');
      document.dispatchEvent(new CustomEvent('leader-feedback', { detail: id }));
    } catch (error) {
      if (!signal.aborted && id === selectedAnswer) { message.textContent = error.message; message.hidden = false; }
    } finally { submit.disabled = false; }
  }, { signal });
  signal.addEventListener('abort', () => {
    for (const dialog of [feedback, reference]) if (dialog.open) dialog.close();
    drafts.clear(); submitted.clear(); field.value = ''; q('citation-content').replaceChildren();
    q('citation-title').textContent = '引用原文'; q('feedback-error').textContent = '';
  }, { once: true });
  return { citation, report, submitted };
}
`;
