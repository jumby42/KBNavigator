const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const { renderMarkdown } = require("../server/services/markdown-service");
const { ApprovalService } = require("../server/services/approval-service");
const { materializeInlineImagesForApproval, signImageReference } = require("../server/workflows/publication-images");
const { StateStore, openDatabase, SCHEMA } = require("../server/persistence/state-store");

test("renders the supported Markdown structures", () => {
  const html = renderMarkdown([
    "# Heading",
    "",
    "- List",
    "- [x] Checked",
    "",
    "3. Numbered",
    "",
    "> Quote with **emphasis** and [link](https://example.com/)",
    "",
    "```js",
    "const answer = 42;",
    "```",
    "",
    "| A | B |",
    "| - | - |",
    "| C | D |"
  ].join("\n"));
  for (const expected of [
    "<h1>Heading</h1>", "<li>List</li>", "disabled", "checked",
    '<ol start="3">', "<blockquote>", "<strong>emphasis</strong>",
    '<a href="https://example.com/">link <span class="kbn-external-label">(external)</span></a>',
    '<code class="language-js">', "<table>", "<td>C</td>"
  ]) {
    assert.ok(html.includes(expected), expected + " missing from " + html);
  }
});

test("raw markup is displayed as text and remote images follow the setting", () => {
  const source = [
    "<strong>Term</strong>",
    "",
    "![Local](/api/asset/Topic/Article/example.png)",
    "![Remote](https://example.com/remote.png)",
    "![Cleartext](http://example.com/cleartext.png)"
  ].join("\n");
  const disabled = renderMarkdown(source);
  assert.match(disabled, /&lt;strong&gt;Term&lt;\/strong&gt;/);
  assert.match(disabled, /src="\/api\/asset\/Topic\/Article\/example.png"/);
  assert.match(disabled, /Remote/);
  assert.match(disabled, /class="kbn-remote-image-label">Remote image blocked \(Remote\)/);
  assert.doesNotMatch(disabled, /example\.com/);
  const enabled = renderMarkdown(source, { allowExternalImages: true });
  assert.match(enabled, /src="https:\/\/example\.com\/remote\.png"/);
  assert.match(enabled, /class="kbn-remote-image-label">Remote image/);
  assert.doesNotMatch(enabled, /cleartext\.png/);
});

test("one staged image can appear twice without storing its staging URL in the published source", async () => {
  const image = { id: "f7c3a405-2de2-4ad7-b236-04ca2cf1cf42", size: 5, flag_ids: "[]" };
  const proof = { flagIds: new Set(), sign: () => "a".repeat(64) };
  const reference = signImageReference(image.id, [], proof.sign);
  const source = "![First][attachment-test]\n![Second][attachment-test]\n\n" +
    "[kbn-staged-images]: <about:blank>\n[attachment-test]: <" + reference + ">\n";
  const result = await materializeInlineImagesForApproval({
    kbPath: "Topic/Article",
    contentMarkdown: source,
    kbAdminService: {
      async linkStagedImage(_article, stored) {
        assert.equal(stored.id, image.id);
        return { ok: true, filename: "image-" + stored.id + ".png" };
      }
    },
    config: { approvals: { maxInlineImageBytes: 16, maxInlineTotalBytes: 16 }, uploads: { maxImageBytes: 16 } },
    proof,
    findStage: (id) => id === image.id ? image : null
  });
  assert.equal(result.ok, true);
  assert.equal(result.converted, 1);
  assert.doesNotMatch(result.content, /data:image|kbn-staged-images|\/api\/staged-image/);
  assert.equal((renderMarkdown(result.content).match(/<img /g) || []).length, 2);
  assert.match(result.content, new RegExp("/api/asset/image-" + image.id + "\\.png"));

  const inCode = await materializeInlineImagesForApproval({
    kbPath: "Topic/Article",
    contentMarkdown: "```md\n" + source,
    kbAdminService: { linkStagedImage: () => assert.fail("No staged image should be linked") },
    config: {}
  });
  assert.equal(inCode.ok, false);
  assert.match(inCode.message, /outside code blocks/);
});

test("ordinary approval writes preserve unsupported HTML records", async (t) => {
  const root = os.tmpdir();
  const approvalsFileAbsolute = path.join(root, "approvals.json");
  const original = "<p>Previous draft</p>";
  const config = {
    paths: { dataDirAbsolute: root, backupsDirAbsolute: path.join(root, "backups"), approvalsFileAbsolute },
    approvals: { maxResolvedHistory: 20 }
  };
  const state = new StateStore(config, root);
  state.db = openDatabase(":memory:");
  t.after(() => state.close());
  state.db.exec(SCHEMA);
  state.createDirectory("");
  state.createDirectory("settings");
  state.setRecord("settings/approvals", Buffer.from(JSON.stringify({
    version: 1,
    settings: { flagEditsRequireApproval: false },
    submissions: [{ id: "previous", path: "Topic/Article", submittedBy: "author",
      status: "pending", updatedAt: new Date(0).toISOString(), contentHtml: original }]
  })));
  await state.run(async () => {
    const approvals = new ApprovalService(config, { info() {} });
    const update = await approvals.submitOrUpdatePending({
      path: "Topic/Article", submittedBy: "author", contentMarkdown: "Replacement"
    });
    assert.equal(update.ok, false);
    assert.equal((await approvals.saveSettings({ flagEditsRequireApproval: true })).ok, true);
    const saved = await approvals.getSubmissionById("previous");
    assert.equal(saved.contentHtml, original);
    assert.equal(Object.hasOwn(saved, "contentMarkdown"), false);
  });
});
