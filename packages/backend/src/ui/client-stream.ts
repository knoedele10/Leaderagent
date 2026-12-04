export const streamClient = String.raw`
// Snapshots are authoritative; dedupe deltas by sequence and replace from the server on gaps.
export function followRun(id, config) {
  const { request, signal, update, stalled, connection, admin } = config;
  const path = '/api/runs/' + encodeURIComponent(id);
  let current = { id, status: 'running', sequence: -1, text: '', trace: [] };
  let source, timer, closed = false, recovering = false, polls = 0, failures = 0;
  function clearTimer() { if (timer != null) clearTimeout(timer); }
  function close() {
    closed = true;
    clearTimer(); source?.close();
    signal?.removeEventListener('abort', close);
  }
  function accept(snapshot) {
    if (closed || !snapshot || snapshot.id !== id || !Number.isInteger(snapshot.sequence) || snapshot.sequence < current.sequence) return;
    current = Object.assign({}, snapshot, { trace: admin ? snapshot.trace || [] : [] });
    const terminal = current.status === 'completed' || current.status === 'failed';
    if (terminal) close();
    update(current, terminal);
  }
  async function recover() {
    if (closed || recovering) return;
    source?.close(); clearTimer(); recovering = true;
    connection?.('连接中断，正在同步运行状态…');
    polls++;
    try {
      const snapshot = await request(path, { signal });
      accept(snapshot); failures = 0;
      if (!closed) {
        if (polls >= 160) { close(); stalled('连接仍未恢复，请重新查看运行状态。'); }
        else timer = setTimeout(recover, 600);
      }
    } catch (error) {
      failures++;
      if (closed || signal?.aborted) return;
      if (error.status === 401 || error.status === 404 || failures >= 4 || polls >= 160) { close(); stalled(error.message); }
      else timer = setTimeout(recover, 850);
    } finally { recovering = false; }
  }
  function on(name, handler) {
    source.addEventListener(name, event => {
      if (closed || recovering) return;
      try { handler(JSON.parse(event.data)); }
      catch { void recover(); }
    });
  }
  if (signal?.aborted) return close;
  signal?.addEventListener('abort', close, { once: true });
  if (typeof EventSource === 'undefined') { void recover(); return close; }
  source = new EventSource(path + '/events');
  timer = setTimeout(recover, 8000);
  on('snapshot', snap => { clearTimer(); connection?.(''); accept(snap); });
  on('final', accept); on('failed', accept);
  if (admin) on('trace', step => {
    if (step.runId !== id || current.trace.some(existing => existing.stepIndex === step.stepIndex)) return;
    current = Object.assign({}, current, { trace: [...current.trace, step] }); update(current, false);
  });
  on('delta', delta => {
    if (!Number.isInteger(delta.sequence) || delta.sequence <= current.sequence) return;
    if (delta.sequence !== current.sequence + 1 || typeof delta.text !== 'string') { void recover(); return; }
    current = Object.assign({}, current, { text: current.text + delta.text, sequence: delta.sequence });
    update(current, false);
  });
  source.addEventListener('error', () => { void recover(); });
  return close;
}
`;
