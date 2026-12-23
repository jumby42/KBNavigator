const { marked } = require("marked");

function markdownText(value) {
  return value.replace(/[\\[\]*_~|`]/g, "\\$&")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// Re-emit Marked's tokens so inline, reference and nested links follow the
// same rules. Reference definitions themselves never travel with the export.
function formatMarkdown(tokens, destination) {
  function inline(items) {
    return items.map((token) => {
      if (token.type === "link" || token.type === "image") {
        const image = token.type === "image";
        const href = destination(token.href, image);
        if (!href) return image ? "[Image unavailable offline]" : "[Link unavailable offline]";
        const label = image ? markdownText(token.text) : inline(token.tokens);
        return (image ? "!" : "") + "[" + label + "](<" + href + ">)";
      }
      if (token.type === "html") return markdownText(token.raw);
      if (token.type === "strong") return "**" + inline(token.tokens) + "**";
      if (token.type === "em") return "*" + inline(token.tokens) + "*";
      if (token.type === "del") return "~~" + inline(token.tokens) + "~~";
      return token.raw;
    }).join("");
  }

  function blocks(items, separator = "\n\n") {
    return items.filter(({ type }) => type !== "space" && type !== "def")
      .map(block).join(separator);
  }

  function block(token) {
    switch (token.type) {
      case "heading": return "#".repeat(token.depth) + " " + inline(token.tokens);
      case "paragraph":
      case "text": return token.tokens ? inline(token.tokens) : token.raw;
      case "blockquote": return blocks(token.tokens).split("\n").map((line) => line ? "> " + line : ">").join("\n");
      case "list": return token.items.map((item, index) => {
        const marker = token.ordered ? String(token.start + index) + ". " : "- ";
        const task = item.task ? (item.checked ? "[x] " : "[ ] ") : "";
        const content = task + blocks(item.tokens.filter(({ type }) => type !== "checkbox"), item.loose ? "\n\n" : "\n");
        return marker + content.split("\n").map((line, number) =>
          number && line ? " ".repeat(marker.length) + line : line).join("\n");
      }).join(token.loose ? "\n\n" : "\n");
      case "table": {
        const row = (cells) => "| " + cells.map(({ tokens }) => inline(tokens).replace(/(?<!\\)\|/g, "\\|")).join(" | ") + " |";
        const divider = "| " + token.align.map((align) => ({
          left: ":---", right: "---:", center: ":---:"
        })[align] || "---").join(" | ") + " |";
        return [row(token.header), divider, ...token.rows.map(row)].join("\n");
      }
      case "html": return markdownText(token.raw.trimEnd());
      default: return token.raw.trimEnd();
    }
  }

  return blocks(tokens) + "\n";
}

function parseMarkdown(source) {
  const tokens = marked.lexer(source);
  const references = new Set();
  marked.walkTokens(tokens, (token) => {
    if (token.type === "link" || token.type === "image") references.add(token.href);
  });
  return { tokens, references };
}

module.exports = { formatMarkdown, markdownText, parseMarkdown };
