export const workbenchCss = String.raw`
:root { color:#172e26; background:#f4f6f3; color-scheme:light; font:15px/1.55 system-ui,"Microsoft YaHei",sans-serif;
  --ink:#172e26; --muted:#4b6258; --accent:#174d41; --accent-hi:#226657; --border:#cddbd2;
  --paper:#fff; --wash:#e8f0eb; --round:12px; --measure:76ch;
}
* { box-sizing:border-box; }
[hidden] { display:none!important; }
body { margin:0; min-width:0; }
a { color:var(--accent); }
button,input,textarea,select { font:inherit; color:inherit; max-width:100%; }
button,select { min-height:40px; }
button { border:1px solid var(--border); border-radius:8px; font-weight:650; background:var(--paper); padding:7px 12px; cursor:pointer; }
button:hover:not(:disabled) { background:var(--wash); }
button:disabled { opacity:.55; cursor:default; }
button.primary { background:var(--accent); color:white; border-color:var(--accent); }
button.primary:hover:not(:disabled) { background:var(--accent-hi); }
button.quiet { border-color:transparent; background:transparent; }
button.danger { color:#8c2e20; }
:focus-visible { outline:3px solid #2763a3; outline-offset:3px; }
input, textarea, select { border:1px solid #9cb3a7; border-radius:8px; padding:8px 10px; background:var(--paper); }
textarea { resize:vertical; }
select { padding-right:12px; }
.sr-only,.skip:not(:focus) { position:absolute; width:1px; height:1px; padding:0; border:0; overflow:hidden; clip-path:inset(50%); }
.skip:focus { position:absolute; z-index:9; left:8px; top:8px; padding:10px; background:var(--paper); }
.topbar { display:flex; gap:24px; align-items:center; padding:12px clamp(12px,4vw,44px); background:var(--paper); border-bottom:1px solid var(--border); flex-wrap:wrap; }
.brand { display:inline-flex; gap:10px; align-items:center; text-decoration:none; font-size:1.12rem; color:var(--ink); }
.brand small { font-size:.86rem; color:var(--muted); }
.brand-mark { display:grid; place-items:center; width:37px; height:37px; border-radius:9px; background:var(--accent); color:#fff; font-weight:800; }
nav,.account { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
nav button { border-color:transparent; padding-inline:11px; }
nav button[aria-current="page"] { color:var(--accent); border-color:#bfd3c9; background:var(--wash); }
.account { margin-left:auto; }
#identity { font-size:.87rem; color:var(--muted); padding-inline:4px; }
.notice { margin:12px auto 0; padding:9px 14px; max-width:min(1360px,96%); color:var(--accent); background:var(--wash); border:1px solid #b5cfc3; border-radius:8px; overflow-wrap:anywhere; }
.notice[data-kind="error"],.error { color:#862c1c; }
main { margin:0 auto; max-width:1440px; padding:clamp(12px,3vw,32px); }
h1,h2,h3,p { margin-top:0; }
h1 { margin-bottom:3px; line-height:1.2; font-size:clamp(1.33rem,3vw,1.75rem); }
h2 { font-size:1.08rem; margin-bottom:8px; }
h3 { font-size:1rem; margin-bottom:7px; }
small,.muted { color:var(--muted); }
.eyebrow { font-size:.76rem; color:var(--accent); letter-spacing:.12em; font-weight:750; margin:0 0 5px; }
.auth-card { margin:clamp(16px,9vh,110px) auto 0; max-width:398px; background:var(--paper); border:1px solid var(--border); border-radius:var(--round); padding:24px; }
.auth-card h1 { margin-bottom:20px; }
.auth-card > button { margin-top:12px; }
.fields { display:grid; gap:12px; min-width:0; }
.fields label { display:grid; gap:4px; font-weight:650; }
.fields button { justify-self:start; }
.fields .error { margin:0; }
.layout { display:grid; grid-template-columns:minmax(170px,232px) minmax(0,1fr); gap:16px; align-items:start; }
.sidebar,.question-pane,.page { min-width:0; border:1px solid var(--border); background:var(--paper); border-radius:var(--round); }
.sidebar { padding:14px; }
.history-toggle { display:none; }
.conversation-list { display:grid; gap:5px; margin-top:12px; max-height:65vh; overflow:auto; }
.conversation-list button { text-align:left; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; font-weight:520; border-color:transparent; }
.conversation-list button[aria-current="true"] { color:var(--accent); background:var(--wash); border-color:#bfd3c9; font-weight:700; }
.question-pane { padding:0 clamp(12px,3vw,34px) 16px; min-height:min(76vh,760px); display:flex; flex-direction:column; }
.conversation-heading,.section-head { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }
.conversation-heading { padding:20px 0 13px; border-bottom:1px solid var(--border); }
.trace { display:flex; flex-wrap:wrap; gap:6px; padding-top:9px; }
.turns { flex:1; min-height:190px; padding-block:14px; }
.turn { margin:0 auto 16px; max-width:var(--measure); }
.turn[data-role="asker"],.turn[data-role="leader"] { border-left:3px solid #7ca58f; background:#edf4ef; border-radius:7px; padding:10px 12px; }
.turn-label { color:var(--muted); font-size:.79rem; font-weight:700; margin:0 0 4px; }
.turn-text,.source-text { white-space:pre-wrap; overflow-wrap:anywhere; margin:0 0 8px; }
.turn-status,.actions { display:flex; gap:7px; align-items:center; flex-wrap:wrap; margin-block:8px; }
.badge { display:inline-flex; align-items:center; border-radius:999px; padding:2px 8px; font-size:.78rem; font-weight:730; background:#e9edf3; color:#344967; }
.badge[data-tone="good"] { background:#dbf1e2; color:#163d27; }
.badge[data-tone="caution"] { background:#faedcd; color:#61370d; }
.badge[data-tone="danger"] { background:#ffe5dd; color:#722510; }
.streaming::after { content:""; display:inline-block; width:7px; height:7px; border-radius:99px; margin-left:5px; background:var(--accent); }
.examples { display:grid; grid-template-columns:repeat(auto-fit,minmax(135px,1fr)); gap:8px; }
.examples button { text-align:left; }
.citation { font-size:.87rem; }
.composer { max-width:var(--measure); width:100%; margin:0 auto; border:1px solid var(--border); border-radius:10px; padding:7px; }
.composer textarea { width:100%; border-color:transparent; min-height:57px; }
.composer-bottom { display:flex; justify-content:space-between; align-items:center; gap:9px; }
#chat-status { max-width:var(--measure); width:100%; margin:4px auto; }
.page { padding:clamp(12px,4vw,28px); }
.page > .section-head { border-bottom:1px solid var(--border); padding-bottom:12px; margin-bottom:14px; }
.stack { display:grid; gap:10px; }
.item { padding:12px; border:1px solid var(--border); border-radius:9px; overflow-wrap:anywhere; }
.item p:last-child { margin-bottom:0; }
.panel-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,255px),1fr)); gap:15px; }
.inline-form { display:flex; flex-wrap:wrap; align-items:end; gap:7px; }
.inline-form label { display:grid; min-width:0; gap:3px; }
.code { font-family:ui-monospace,Consolas,monospace; overflow-wrap:anywhere; }
.kpi-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:8px; }
.kpi-box { border:1px solid var(--border); background:var(--wash); border-radius:9px; padding:10px 12px; display:grid; gap:4px; }
.pill-bar { display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
.dropzone { border:2px dashed #9cb3a7; border-radius:10px; padding:16px; text-align:center; background:#f8fbf9; cursor:pointer; }
.dropzone[data-over="true"] { border-color:var(--accent); background:var(--wash); }
.trace-panel { margin-top:8px; border:1px solid var(--border); border-radius:8px; padding:8px 10px; background:#f8fbf9; font-size:.87rem; }
.trace-panel > summary { cursor:pointer; font-weight:650; color:var(--accent); }
.trace-card { padding:8px 10px; border:1px solid var(--border); border-radius:7px; background:var(--paper); }
dialog { width:min(460px,calc(100% - 24px)); border:1px solid var(--border); border-radius:var(--round); padding:18px; max-height:94vh; }
dialog::backdrop { background:#18292080; }
dialog.drawer { position:fixed; inset:0 0 0 auto; margin:0; max-height:100dvh; height:100dvh; width:min(590px,100%); border-radius:0; }
dialog .section-head { margin-bottom:13px; }
@media (max-width:700px) {
  .topbar { gap:8px; }
  .account { margin-left:0; }
  .account,#top-nav { width:100%; }
  .layout { grid-template-columns:minmax(0,1fr); gap:8px; }
  .question-pane { min-height:0; }
  .history-title { display:none; }
  .history-toggle { display:inline-block; }
  .conversation-list { max-height:180px; }
  .history-toggle[aria-expanded=false] ~ .conversation-list { display:none; }
  .composer-bottom small { font-size:.73rem; }
}
`;
