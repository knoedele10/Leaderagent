export const settingsClient = String.raw`
import { actionbar, badge, button, field, item, node, notice } from '/app/dom.js';

const PRESETS = {
  ollama: { url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
  lmstudio: { url: 'http://127.0.0.1:1234/v1', model: 'qwen2.5-7b-instruct' },
  deepseek: { url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  qwen: { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  openai_compatible: { url: '', model: 'gpt-4o-mini' },
  fallback: { url: '', model: 'local-leader-twin' },
};

const SOURCE_TEXT = { override: '已保存独立配置（热生效）', env: '读取环境变量', fallback: '内置规则模式' };

export function settingsSection({ api, signal }) {
  const wrap = node('section', null, 'stack');
  const statusBar = actionbar(), testResult = node('div', null, 'stack');
  const form = node('form', null, 'fields');
  const fProvider = field('provider', '服务提供商', {
    options: [
      ['ollama', 'Ollama 本地'], ['lmstudio', 'LM Studio 本地'], ['deepseek', 'DeepSeek'],
      ['qwen', '通义千问 (DashScope)'], ['openai_compatible', 'OpenAI 兼容自定义'], ['fallback', '内置规则引擎（免密钥）'],
    ],
  });
  const fUrl = field('baseUrl', 'API Base URL', { type: 'url', placeholder: 'https://api.deepseek.com/v1' });
  const fKey = field('apiKey', 'API Key（留空保持原密钥不变）', { type: 'password', autocomplete: 'new-password' });
  const fModel = field('modelId', '默认对话 Model ID', { required: true, maxLength: 128 });
  const fLabel = field('modelLabel', '展示名称（可选）', { maxLength: 64 });

  const clearWrap = node('label', '清除已保存密钥', 'pill-bar');
  const clearChk = document.createElement('input'); clearChk.type = 'checkbox'; clearChk.name = 'clearApiKey';
  clearWrap.prepend(clearChk);

  const imgWrap = node('label', '支持图片 / 多模态', 'pill-bar');
  const imgChk = document.createElement('input'); imgChk.type = 'checkbox'; imgChk.name = 'supportsImage';
  imgWrap.prepend(imgChk);

  const saveBtn = node('button', '保存并立即生效', 'primary'); saveBtn.type = 'submit';
  const testBtn = button('测试连接', () => void runTest());
  const resetBtn = button('恢复默认', () => void runReset(), 'danger');
  const errorBox = node('p', '', 'error'); errorBox.hidden = true; errorBox.setAttribute('role', 'alert');

  form.append(fProvider.wrap, fUrl.wrap, fKey.wrap, clearWrap, fModel.wrap, fLabel.wrap, imgWrap, errorBox,
    actionbar(saveBtn, testBtn, resetBtn));
  const card = item('对话大模型 API 设置', statusBar,
    node('p', '配置当前工作台的对话模型接口，保存后免重启热生效。Embedding 向量与本地认知蒸馏固定使用本机 Ollama (bge-m3)。', 'muted'),
    node('p', '保存 HTTPS 云端接口会启用云端回复。寒暄仅发送类型，开放式追问只发送脱敏后的本轮问题；Brain 润色另附公开已核验答复，引用原文用占位符代替。脱敏可能漏掉敏感信息，请勿填写秘密或个人敏感信息。', 'muted'),
    form, testResult);
  wrap.append(card);

  let currentData, epoch = 0;

  function applyView(view) {
    currentData = view;
    statusBar.replaceChildren(
      badge(SOURCE_TEXT[view.source] || view.source, view.source === 'override' ? 'good' : null),
      badge(view.remoteConfigured ? '对话接口已配置' : '规则兜底模式', view.remoteConfigured ? 'good' : 'caution'),
      badge(view.hasApiKey ? '密钥：' + view.apiKeyMask : '未配置密钥')
    );
    if (view.cloudChatEnabled) statusBar.append(badge('Brain 云端回复已启用', 'caution'));
    fProvider.input.value = view.provider || 'ollama';
    fUrl.input.value = view.baseUrl || '';
    fKey.input.value = ''; clearChk.checked = false;
    fKey.input.placeholder = view.source === 'env' && view.hasApiKey
      ? '读取环境变量密钥；保存独立配置请填写 API Key'
      : view.hasApiKey ? '已保存 ' + view.apiKeyMask + '（留空不变）' : '本地地址可留空，远程接口请填 sk-...';
    fModel.input.value = view.modelId || '';
    fLabel.input.placeholder = view.modelLabelIsDefault ? view.modelLabel || '' : '';
    fLabel.input.value = view.modelLabelIsDefault ? '' : view.modelLabel || '';
    imgChk.checked = Boolean(view.supportsImage);
    syncVisibility();
  }

  function syncVisibility() {
    const fb = fProvider.input.value === 'fallback';
    fUrl.wrap.hidden = fb; fUrl.input.disabled = fb;
    fKey.wrap.hidden = fb; clearWrap.hidden = fb; imgWrap.hidden = fb;
  }

  function payload() {
    return {
      provider: fProvider.input.value,
      baseUrl: fUrl.input.value.trim(),
      apiKey: fKey.input.value.trim(),
      clearApiKey: clearChk.checked,
      modelId: fModel.input.value.trim(),
      modelLabel: fLabel.input.value.trim(),
      supportsImage: imgChk.checked,
    };
  }

  fProvider.input.addEventListener('change', () => {
    const next = PRESETS[fProvider.input.value];
    const presetUrls = new Set(Object.values(PRESETS).map(p => p.url).filter(Boolean));
    const presetModels = new Set(Object.values(PRESETS).map(p => p.model));
    if (next && (!fUrl.input.value.trim() || presetUrls.has(fUrl.input.value.trim()))) fUrl.input.value = next.url;
    if (next && (!fModel.input.value.trim() || presetModels.has(fModel.input.value.trim()))) fModel.input.value = next.model;
    if (currentData?.provider !== fProvider.input.value && currentData?.modelLabelIsDefault) {
      if (fLabel.input.value === currentData.modelLabel) fLabel.input.value = '';
      fLabel.input.placeholder = '';
    }
    syncVisibility();
  }, { signal });

  async function runTest() {
    testBtn.disabled = true; errorBox.hidden = true;
    testResult.replaceChildren(node('p', '正在探测接口连通性…', 'muted'));
    try {
      const res = await api('/api/admin/settings/model/test', { body: payload() });
      if (signal.aborted) return;
      const checks = actionbar();
      if (typeof res.modelsReachable === 'boolean') {
        checks.append(badge(res.modelsReachable ? '模型列表可用' : '模型列表不可用', res.modelsReachable ? 'good' : 'caution'));
      }
      if (typeof res.chatReachable === 'boolean') {
        checks.append(badge(res.chatReachable ? '当前模型对话通过' : '当前模型对话失败', res.chatReachable ? 'good' : 'danger'));
      } else {
        checks.append(badge(res.ok ? '测试通过' : '测试失败', res.ok ? 'good' : 'danger'));
      }
      testResult.replaceChildren(checks, node('p', res.message, 'muted'));
      if (res.models?.length) {
        const picks = actionbar(...res.models.slice(0, 8).map(id => button('选用 ' + id, () => { fModel.input.value = id; }, 'quiet')));
        testResult.append(picks);
      }
    } catch (err) {
      if (!signal.aborted) { testResult.replaceChildren(); errorBox.textContent = err.message; errorBox.hidden = false; }
    } finally { testBtn.disabled = false; }
  }

  async function runReset() {
    if (!confirm('确认恢复默认 API 设置并移除当前工作台保存的配置？')) return;
    resetBtn.disabled = true; errorBox.hidden = true; testResult.replaceChildren();
    try {
      const next = await api('/api/admin/settings/model', { method: 'DELETE' });
      if (!signal.aborted) {
        applyView(next); document.dispatchEvent(new Event('leader-models-changed')); notice('已恢复默认模型配置。');
      }
    } catch (err) { if (!signal.aborted) { errorBox.textContent = err.message; errorBox.hidden = false; } }
    finally { resetBtn.disabled = false; }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault(); errorBox.hidden = true; saveBtn.disabled = true;
    try {
      const next = await api('/api/admin/settings/model', { method: 'PUT', body: payload() });
      if (!signal.aborted) {
        applyView(next); testResult.replaceChildren(); document.dispatchEvent(new Event('leader-models-changed'));
        notice('对话大模型 API 配置已保存并立即生效！');
      }
    } catch (err) {
      if (!signal.aborted) { errorBox.textContent = err.message; errorBox.hidden = false; }
    } finally { saveBtn.disabled = false; }
  }, { signal });

  async function refresh() {
    const pass = ++epoch;
    try {
      const view = await api('/api/admin/settings/model');
      if (!signal.aborted && pass === epoch) applyView(view);
    } catch (err) {
      if (!signal.aborted && pass === epoch) { errorBox.textContent = err.message; errorBox.hidden = false; }
    }
  }
  return { wrap, refresh, current: () => currentData };
}
`;
