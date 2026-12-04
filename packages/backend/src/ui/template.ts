export const workbenchHtml = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>Leader · 工作台</title>
  <link rel="icon" href="/app/icon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/app/styles.css">
  <script type="module" src="/app/app.js"></script>
</head>
<body>
  <a class="skip" href="#main">跳转至主内容</a>
  <header class="topbar">
    <a href="/app" class="brand"><span class="brand-mark" aria-hidden="true">L</span><span><strong>Leader</strong><small> 工作台</small></span></a>
    <nav id="top-nav" aria-label="工作台导航" hidden>
      <button type="button" data-page="chat" aria-current="page">问答</button>
      <button type="button" data-page="knowledge">知识目录</button>
    </nav>
    <div class="account" id="account" hidden>
      <span id="identity"></span>
      <label for="preference" class="sr-only">答复偏好</label>
      <select id="preference"><option value="steps">分步答复</option><option value="brief">精简答复</option></select>
      <button id="preference-retry" class="quiet" type="button" hidden>重试加载偏好</button>
      <button type="button" id="logout" class="quiet">退出</button>
    </div>
  </header>
  <div id="notice" class="notice" role="status" hidden></div>
  <main id="main" tabindex="-1">
    <section id="boot" class="auth-card" aria-busy="true">
      <p class="eyebrow">工作台</p><h1>正在核对登录状态</h1><p class="muted">请稍候。</p><button type="button" id="boot-retry" hidden>重新连接</button>
    </section>
    <section id="auth-panel" class="auth-card" hidden>
      <p class="eyebrow">Leader 工作台</p><h1 id="auth-title">登录</h1>
      <form id="auth-form" class="fields">
        <label>用户名<input name="username" required minlength="3" maxlength="32" autocomplete="username"></label>
        <label id="name-field" hidden>显示名称<input name="displayName" maxlength="40" autocomplete="name"></label>
        <label>密码<input name="password" type="password" required minlength="6" maxlength="128" autocomplete="current-password"></label>
        <p id="auth-error" role="alert" class="error" hidden></p>
        <button class="primary" id="auth-submit" type="submit">登录</button>
      </form>
      <button id="auth-toggle" type="button" class="quiet">注册员工账号</button>
    </section>
    <div id="workspace" hidden>
      <section id="page-chat" class="layout" aria-label="会话与问答">
        <aside class="sidebar" aria-label="会话历史">
          <button class="quiet history-toggle" id="history-toggle" type="button" aria-controls="conversation-list" aria-expanded="false">会话历史</button>
          <h2 class="history-title">会话历史</h2><button type="button" id="new-conversation">+ 新会话</button>
          <div id="conversation-list" class="conversation-list" aria-label="历史会话"></div>
        </aside>
        <div class="question-pane">
          <header class="conversation-heading"><div><p class="eyebrow">问答</p><h1 id="conversation-title">新会话</h1></div><span id="knowledge-state" class="badge" hidden></span></header>
          <div id="trace" class="trace" aria-label="运行阶段" hidden></div>
          <div id="turns" class="turns" aria-label="消息记录"></div>
          <p id="chat-status" class="muted" role="status"></p>
          <form id="chat-form" class="composer">
            <label for="question" class="sr-only">给 Leader 提问</label>
            <textarea id="question" name="content" rows="2" maxlength="4000" placeholder="说说你遇到的情况…" required></textarea>
            <div class="composer-bottom"><small>可补充校区、适用范围或已核实的信息</small>
              <label id="chat-model-field" for="chat-model" hidden>模型 <select id="chat-model"></select></label>
              <button id="send" type="submit" class="primary">发送</button></div>
          </form>
        </div>
      </section>
      <section id="page-knowledge" class="page" hidden><header class="section-head"><div><p class="eyebrow">资料</p><h1>正式知识目录</h1></div><button data-refresh="knowledge" type="button">刷新</button></header><div id="knowledge-content"></div></section>
      <section id="page-review" class="page" hidden><header class="section-head"><div><p class="eyebrow">领导</p><h1>复盘与共享经验</h1></div><button data-refresh="review" type="button">刷新</button></header><div id="review-content"></div></section>
      <section id="page-admin" class="page" hidden><header class="section-head"><div><p class="eyebrow">管理</p><h1>资料与账号</h1></div><button data-refresh="admin" type="button">刷新</button></header><div id="admin-content"></div></section>
    </div>
  </main>
  <dialog id="citation-dialog" class="drawer" aria-labelledby="citation-title">
    <header class="section-head"><h2 id="citation-title">引用原文</h2><button type="button" data-close="citation-dialog">关闭</button></header>
    <div id="citation-content"></div>
  </dialog>
  <dialog id="feedback-dialog" aria-labelledby="feedback-title">
    <header class="section-head"><h2 id="feedback-title">送交复盘</h2><button type="button" data-close="feedback-dialog">关闭</button></header>
    <form id="feedback-form" class="fields">
      <label for="feedback-reason">哪里需要纠正？</label><textarea id="feedback-reason" rows="4" minlength="2" maxlength="1000" required></textarea>
      <p id="feedback-error" class="error" role="alert" hidden></p><button class="primary" type="submit">提交反馈</button>
    </form>
  </dialog>
</body>
</html>`

export const workbenchIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="11" fill="#174d41"/><path fill="#fff" d="M15 11h6v21h13v5H15z"/></svg>'
