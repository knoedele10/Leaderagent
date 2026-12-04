import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chatClient } from '../src/ui/client-chat.js'
import { domClient } from '../src/ui/client-dom.js'
import { workbenchClient } from '../src/ui/client-core.js'
import { settingsClient } from '../src/ui/client-settings.js'

test('saved conversation turns do not show evidence confidence, while business turns still do', async () => {
  const source = chatClient.replace(/^import .*;$/gm, '') + String.raw`
    function node(tag, text, className) {
      return { tag, className, textContent: text, children: [], dataset: {}, classList: { toggle() {} },
        listeners: {}, setAttribute() {}, addEventListener(type, fn) { this.listeners[type] = fn; }, focus() { this.focused = true; },
        append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; this.renders = (this.renders || 0) + 1; } };
    }
    const root = new Map();
    function q(name) { if (!root.has(name)) root.set(name, node(name)); return root.get(name); }
    const document = new EventTarget();
    const crypto = { randomUUID: () => 'test-id' };
    document.createTextNode = text => node('text', text);
    const badge = text => node('badge', text);
    const button = (text, click) => Object.assign(node('button', text), { click });
    const followRun = (_id, cfg) => { cfg.stalled('lost connection'); return () => {}; };
    const actionbar = () => node('actions');
    const pathId = String;
    export async function show(turns) {
      const chat = mountChat({ user: { role: 'employee' }, signal: new AbortController().signal,
        dialogs: { submitted: new Set() }, api: async path => path === '/api/conversations'
          ? { conversations: [{ id: 'c', mode: 'ask' }] } : { turns } });
      await chat.initialize();
      return q('turns').children.map(turn => turn.children.find(el => el.className === 'turn-status')
        .children.map(badge => badge.textContent));
    }
    export async function exerciseClarification() {
      const messages = [];
      const turns = [
        { id: 'clarification', role: 'twin', run: { status: 'completed', answer: { id:'a', kind: 'needs_more_info',
          confidence: 'low', clarifications: [{ label: '添加范围', fill: '适用范围是：' },
            { label: '了解收费标准', fill: '我想了解课程的收费标准。' }] } } },
        { id: 'running', role: 'twin', run: { id: 'run-x', status: 'running' } },
      ];
      const chat = mountChat({ user: { role: 'employee' }, signal: new AbortController().signal,
        dialogs: { submitted: new Set() }, api: async (path, opts) => {
          if (path === '/api/conversations') return { conversations: [{ id: 'c', mode: 'ask' }] };
          if (path.endsWith('/messages')) messages.push(opts.body);
          return { turns };
        } });
      await chat.initialize();
      const [clarifications, actions] = q('turns').children[0].children.filter(node => node.tag === 'actions');
      clarifications.children.find(node => node.textContent === '添加范围').click();
      const input = q('question');
      const beforeSend = { readOnly: input.readOnly, focused: input.focused, text: input.value, messages: messages.length,
        choices: clarifications.children.map(node => node.textContent), visible: !clarifications.hidden,
        tools: actions.children.map(node => node.textContent),
        runningBarHidden: q('turns').children[1].children.find(node => node.tag === 'actions').hidden };
      clarifications.children.find(node => node.textContent === '了解收费标准').click();
      return { ...beforeSend, sent: messages.map(message => message.content) };
    }
    export async function exerciseModels() {
      const ctrl = new AbortController();
      let current = 'model-v1', catalogs = 0;
      const posts = [];
      const chat = mountChat({ user: { role: 'employee' }, signal: ctrl.signal, dialogs: { submitted: new Set() },
        api: async (path, opts) => {
          if (path === '/api/workbench/models') {
            catalogs++; return { models: [{ id: current }], defaultModelId: current };
          }
          if (path === '/api/conversations') return { conversations: [{ id: 'c', mode: 'ask' }] };
          if (path.endsWith('/messages')) {
            posts.push(opts.body.modelId);
            if (opts.body.modelId !== current) throw Object.assign(new Error('stale model'), { status: 400 });
          }
          return { turns: [] };
        } });
      await chat.initialize();
      const select = q('chat-model'), input = q('question'), send = q('send');
      const renderCount = select.renders;
      await chat.refreshModels();
      const identicalUnchanged = select.renders === renderCount;
      const noFocusReload = select.listeners.focus === undefined;
      current = 'model-v2'; input.value = '测试';
      q('chat-form').listeners.submit({ preventDefault() {} });
      while (send.disabled) await new Promise(resolve => setTimeout(resolve, 0));
      const after400 = select.value;
      current = 'model-v3';
      document.dispatchEvent(new Event('leader-models-changed'));
      await new Promise(resolve => setTimeout(resolve, 0));
      const afterEvent = select.value;
      ctrl.abort();
      return { identicalUnchanged, noFocusReload, after400, afterEvent, catalogs, posts };
    }
  `
  const { show, exerciseClarification, exerciseModels } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
  const turn = (id: string, kind: string, confidence: string) => ({ id, role: 'twin', run: {
    status: 'completed', text: '答复', answer: { id, kind, confidence },
  } })
  assert.deepEqual(await show([
    turn('old-greeting', 'conversation', 'high'),
    turn('new-greeting', 'conversation', 'low'),
    turn('bare-opening', 'needs_more_info', 'low'),
    turn('business', 'answered', 'high'),
  ]), [[], [], [], ['有直接依据']])
  assert.deepEqual(await exerciseClarification(), { readOnly: false, focused: true, text: '适用范围是：', messages: 0,
    choices: ['添加范围', '了解收费标准'], visible: true, tools: ['复制答复', '纠错反馈'], runningBarHidden: true,
    sent: ['我想了解课程的收费标准。'] })
  assert.deepEqual(await exerciseModels(), { identicalUnchanged: true, noFocusReload: true,
    after400: 'model-v2', afterEvent: 'model-v3', catalogs: 4, posts: ['model-v1'] })
  assert.match(workbenchClient, /if \(returningToChat\) void session\.chat\.refreshModels\(\)/)
  assert.equal(settingsClient.split('leader-models-changed').length, 3)
})

test('action bars omit optional badges instead of rendering null or undefined text', async () => {
  const fixture = String.raw`
    const document = { createElement: () => ({ children: [], append(...items) {
      this.children.push(...items.map(item => item && typeof item === 'object' ? item : String(item)));
    } }) };
  `
  const { actionbar } = await import('data:text/javascript;base64,' + Buffer.from(fixture + domClient).toString('base64'))
  const first = { label: '检索' }, last = { label: '核验' }
  assert.deepEqual(actionbar(first, null, undefined, last).children, [first, last])
})
