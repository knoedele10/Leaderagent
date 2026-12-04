import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { KnowledgeStore } from "../src/knowledge.js";

const documentId = "training";
const currentVersion = { documentId, version: "2026-v10" };
const replacement = { documentId, version: "2026-v11" };
const archive = { documentId, version: "2026-v4" };

function markdown(
  { documentId, version }: { documentId: string; version: string },
  title: string,
  body = title,
  status: "sample" | "reviewed" = "reviewed",
) {
  return [
    "---",
    `id: ${documentId}`,
    `version: ${version}`,
    `title: ${title}`,
    "source: 合成发布测试资料",
    "kind: policy",
    `status: ${status}`,
    "---",
    body,
  ].join("\n");
}

test("staging a draft or backfill preserves the published version and historical citation", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new KnowledgeStore(db);
    store.stageDocuments([{
      markdown: markdown(currentVersion, "试听预约", "现行试听预约流程。"),
      category: "02-咨询审核与试听报名",
      expected: currentVersion,
    }]);
    assert.deepEqual(store.readiness(), { activeReviewedDocuments: 0, activeReviewedPassages: 0 });
    assert.equal(store.preview(documentId, currentVersion.version, "p1"), null);
    store.publishDocuments([currentVersion]);

    const currentCitation = store.preview(documentId, currentVersion.version, "p1");
    assert.ok(currentCitation);
    assert.equal(store.listPublishedDocuments()[0]?.category, "02-咨询审核与试听报名");
    store.stageMarkdown(markdown(replacement, "试听预约", "旁听预约新草稿。", "sample"));
    store.stageMarkdown(markdown(archive, "试听预约", "历史试听预约流程。"));

    assert.equal(store.searchReviewed("试听预约", {}).hits[0]?.version, currentVersion.version);
    assert.equal(store.searchSamples("预约")[0]?.version, replacement.version);
    assert.equal(store.preview(documentId, archive.version, "p1"), null);
    assert.deepEqual(store.preview(documentId, currentVersion.version, "p1"), currentCitation);
    assert.equal(store.readiness().activeReviewedDocuments, 1);
  } finally {
    db.close();
  }
});

test("imports and releases are atomic, and a stale publish cannot restore a historical version", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new KnowledgeStore(db);
    const withVersion = (version: string) => ({ documentId: "finance", version });
    store.importMarkdown(markdown(currentVersion, "试听预约"));
    store.importMarkdown(markdown(withVersion("1"), "财务审批"));

    assert.throws(() => store.stageDocuments([
      { markdown: markdown(replacement, "试听预约", "新试听预约。") },
      { markdown: markdown(currentVersion, "试听预约", "同一版本不能覆盖。") },
    ]), /内容不同/);
    assert.throws(() => store.publishDocuments([replacement]), /未登记/);

    store.stageDocuments([
      { markdown: markdown(replacement, "试听预约", "新试听预约。") },
      { markdown: markdown(withVersion("2"), "财务审批", "新版审批流程。") },
    ]);
    db.exec(`
      CREATE TRIGGER reject_bad_publish
      BEFORE UPDATE OF active ON knowledge_documents
      WHEN NEW.document_id = 'finance' AND NEW.version = '2' AND NEW.active = 1
      BEGIN SELECT RAISE(ABORT, 'release interrupted'); END;
    `);
    assert.throws(() => store.publishDocuments([replacement, withVersion("2")]), /release interrupted/);
    assert.equal(store.searchReviewed("试听预约", {}).hits[0]?.version, currentVersion.version);
    assert.equal(store.searchReviewed("财务审批", {}).hits[0]?.version, "1");
    assert.equal(store.preview(documentId, replacement.version, "p1"), null);

    db.exec("DROP TRIGGER reject_bad_publish");
    store.publishDocuments([replacement, withVersion("2")]);
    assert.equal(store.publishDocuments([replacement])[0]?.published, false);
    assert.equal(store.searchReviewed("试听预约", {}).hits[0]?.version, replacement.version);
    assert.ok(store.preview(documentId, currentVersion.version, "p1"));
    assert.throws(() => store.publishDocuments([currentVersion]), /历史已发布版本/);
    assert.throws(() => store.publishDocuments([currentVersion, replacement], { restore: true }), /不能重复/);

    store.publishDocuments([currentVersion], { restore: true });
    assert.equal(store.searchReviewed("试听预约", {}).hits[0]?.version, currentVersion.version);
    assert.equal(store.withdraw(documentId, currentVersion.version), true);
    assert.throws(() => store.publishDocuments([currentVersion], { restore: true }), /撤回/);
  } finally {
    db.close();
  }
});

test("sample and historical terms never change formal BM25 ordering", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new KnowledgeStore(db);
    store.importMarkdown(markdown({ documentId: "receipt", version: "1" }, "收据"));
    store.importMarkdown(markdown({ documentId: "invoice", version: "1" }, "发票"));
    const ranks = () => store.searchReviewed("收据 发票", {}).hits.map(hit => hit.documentId);
    assert.deepEqual(ranks(), ["receipt", "invoice"]);

    for (let index = 1; index <= 40; index++) {
      const sample = { documentId: `sample-${index}`, version: "1" };
      store.stageMarkdown(markdown(sample, "收据", "收据", "sample"));
    }
    assert.deepEqual(ranks(), ["receipt", "invoice"]);
    for (let index = 1; index <= 40; index++) {
      store.importMarkdown(markdown({ documentId: "archive", version: String(index) }, "发票"));
    }
    store.importMarkdown(markdown({ documentId: "archive", version: "41" }, "库存"));
    assert.deepEqual(ranks(), ["receipt", "invoice"]);
    assert.equal(store.readiness().activeReviewedPassages, 3);
  } finally {
    db.close();
  }
});

test("parents supply applicable context without indexing scope labels or divider-only passages", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new KnowledgeStore(db);
    store.importMarkdown(markdown(currentVersion, "收款与开票办理", [
      "## 发票与收据办理",
      "【适用范围：公司发票】",
      "### 收款核对",
      "只能核对本次订单。",
      "### 开票材料",
      "开票申请表和付款凭证。",
      "### 分隔",
      "---",
    ].join("\n")));

    assert.equal(store.preview(documentId, currentVersion.version, "p1")?.text, "只能核对本次订单。");
    const leaf = store.preview(documentId, currentVersion.version, "p2");
    assert.ok(leaf);
    assert.deepEqual(leaf.sectionPath, ["收款与开票办理", "发票与收据办理", "开票材料"]);
    assert.equal(leaf.context, "【适用范围：公司发票】");
    assert.equal(leaf.text, "开票申请表和付款凭证。");
    assert.equal(store.preview(documentId, currentVersion.version, "p3")?.text, "---");
    assert.equal(store.readiness().activeReviewedPassages, 2);
    assert.ok([...store.reviewedCandidates("开票材料", {}, "policy")]
      .some(hit => hit.passageId === "p2" && hit.context === leaf.context));
    assert.equal(
      [...store.reviewedCandidates("适用范围", {}, "policy")]
        .some(hit => hit.text.trim() === "【适用范围：公司发票】"),
      false,
    );
  } finally {
    db.close();
  }
});

test("consult opening scripts stay citable while scope labels do not become evidence", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new KnowledgeStore(db);
    store.importMarkdown(`---
id: edu-v1-consult-opening
version: v1.0-desensitized
title: 咨询开场、摸底问题与话术
source: 单元测试夹具
status: reviewed
kind: case
---

## 一、通用标准开场与摸底三问

【适用范围：线上课 / 线下课通用 | 阶段：刚通过学员微信】

### 1. 破冰自我介绍话术
> 同学你好呀，我是教务老师 XX 老师。

### 2. 精准摸底三连问
> 先了解英文基础、提升动机和目标程度。
`);
    const first = store.preview("edu-v1-consult-opening", "v1.0-desensitized", "p1");
    assert.ok(first);
    assert.match(first.text, /同学你好呀/);
    assert.equal(first.context, "【适用范围：线上课 / 线下课通用 | 阶段：刚通过学员微信】");
    assert.equal(
      [...store.reviewedCandidates("适用范围 线上课", {}, "case")]
        .some(hit => hit.text.includes("适用范围")),
      false,
    );
    assert.ok([...store.reviewedCandidates("破冰 自我介绍", {}, "case")]
      .some(hit => hit.passageId === "p1" && hit.text.includes("同学你好呀")));
  } finally {
    db.close();
  }
});

test("legacy storage upgrades without changing the IDs, current version, or archived citations", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE knowledge_documents (
        document_id TEXT NOT NULL, version TEXT NOT NULL, title TEXT NOT NULL, source TEXT NOT NULL,
        status TEXT NOT NULL, markdown TEXT NOT NULL, active INTEGER NOT NULL, withdrawn INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (document_id, version)
      ) STRICT;
      CREATE TABLE knowledge_passages (
        row_id INTEGER PRIMARY KEY, document_id TEXT NOT NULL, version TEXT NOT NULL, passage_id TEXT NOT NULL,
        section TEXT NOT NULL, text TEXT NOT NULL,
        UNIQUE (document_id, version, passage_id)
      ) STRICT;
      CREATE VIRTUAL TABLE knowledge_search USING fts5(title_terms, section_terms, passage_terms);
    `);
    const docs = db.prepare("INSERT INTO knowledge_documents VALUES (?, ?, ?, ?, ?, ?, ?, 0)");
    const passages = db.prepare("INSERT INTO knowledge_passages VALUES (?, ?, ?, 'p1', ?, ?)");
    const existing = [
      { documentId: "legacy", version: "1", title: "发票", body: "历史发票条款。", active: 0, status: "reviewed" },
      { documentId: "legacy", version: "2", title: "发票", body: "现行发票条款。", active: 1, status: "reviewed" },
      { documentId: "sample-legacy", version: "a1", title: "收据", body: "原样例收据。", active: 1, status: "sample" },
    ] as const;
    existing.forEach((doc, index) => {
      docs.run(doc.documentId, doc.version, doc.title, "旧资料", doc.status,
        markdown(doc, doc.title, doc.body, doc.status), doc.active);
      passages.run(20 + index, doc.documentId, doc.version, doc.title, doc.body);
    });

    const store = new KnowledgeStore(db);
    assert.equal(store.preview("legacy", "1", "p1")?.text, "历史发票条款。");
    assert.equal(store.preview("legacy", "2", "p1")?.text, "现行发票条款。");
    assert.deepEqual(store.searchReviewed("发票", {}, "fact").hits.map(hit => hit.version), ["2"]);
    assert.deepEqual(store.searchSamples("收据").map(hit => hit.version), ["a1"]);
    assert.deepEqual(store.readiness(), { activeReviewedDocuments: 1, activeReviewedPassages: 1 });

    const reOpened = new KnowledgeStore(db);
    assert.deepEqual(reOpened.searchReviewed("发票", {}).hits, store.searchReviewed("发票", {}).hits);
    assert.equal(db.prepare("SELECT row_id FROM knowledge_passages WHERE version = '1'").get()?.row_id, 20);
  } finally {
    db.close();
  }
});

test("a private rule prevents inherited context from entering the index for its siblings", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new KnowledgeStore(db);
    store.stageMarkdown(markdown(currentVersion, "样例文件", [
      "## 专门群组",
      "【适用范围：临时授权】",
      "### 申领材料",
      "填写表单乙。",
    ].join("\n")));
    db.exec(`
      CREATE TABLE knowledge_passage_rules (passage_row_id INTEGER, visibility TEXT);
      INSERT INTO knowledge_passage_rules
        SELECT row_id, 'private' FROM knowledge_passages WHERE passage_id = 'p1';
    `);
    store.publishDocuments([currentVersion]);

    assert.equal(store.preview(documentId, currentVersion.version, "p1")?.text, "填写表单乙。");
    assert.equal(store.preview(documentId, currentVersion.version, "p1")?.context, "【适用范围：临时授权】");
    // Private passages force restricted indexing: inherited scope text must not enter FTS.
    assert.deepEqual([...store.reviewedCandidates("临时授权", {}, "policy")].map(hit => hit.passageId), []);
    assert.deepEqual([...store.reviewedCandidates("专门群组", {}, "policy")].map(hit => hit.passageId), []);
    assert.deepEqual([...store.reviewedCandidates("填写表单乙", {}, "policy")].map(hit => hit.passageId), ["p1"]);
    assert.equal(Object.hasOwn(store.listPublishedDocuments()[0]!, "source"), false);
  } finally {
    db.close();
  }
});
