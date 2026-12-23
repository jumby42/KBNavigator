const { Marked, Renderer } = require("marked");
const sanitizeHtml = require("sanitize-html");

const HTML_ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const defaultRenderer = Renderer.prototype;
const remoteReference = /^(?:https?:)?\/\//i;
function escapeText(text) {
  return text.replace(/[&<>]/g, (character) => HTML_ENTITIES[character]);
}

function createParser(allowExternalImages) {
  return new Marked({
    gfm: true,
    renderer: {
      html({ text }) {
        return escapeText(text);
      },
      link(token) {
        const html = defaultRenderer.link.call(this, token);
        return /^https?:\/\//i.test(token.href)
          ? html.replace(/<\/a>$/, ' <span class="kbn-external-label">(external)</span></a>')
          : html;
      },
      image(token) {
        if (!remoteReference.test(token.href)) return defaultRenderer.image.call(this, token);
        if (!allowExternalImages || !isHttpsUrl(token.href)) {
          const description = token.text ? " (" + escapeText(token.text) + ")" : "";
          return '<span class="kbn-remote-image-label">Remote image blocked' + description + "</span>";
        }
        return defaultRenderer.image.call(this, token) + ' <span class="kbn-remote-image-label">Remote image</span>';
      }
    }
  });
}

const parser = createParser(false);
const parserWithExternalImages = createParser(true);

const INLINE_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i;
const STAGED_IMAGE_PATH = /^\/api\/staged-image\/([a-f0-9-]{36})(?:#kbn-image\.[a-z0-9_-]+\.[0-9a-f]{64})?$/i;

function renderMarkdown(source, { allowExternalImages = false, allowStagedImages = false, mapLocalAsset, mapStagedImage } = {}) {
  const renderer = allowExternalImages === true ? parserWithExternalImages : parser;
  return sanitizeHtml(renderer.parse(String(source ?? "")), {
    allowedTags: [
      "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "strong", "em", "del",
      "ul", "ol", "li", "blockquote", "pre", "code", "table", "thead", "tbody",
      "tr", "th", "td", "a", "img", "input", "span"
    ],
    allowedAttributes: {
      a: ["href", "title"],
      img: ["src", "alt", "title"],
      ol: ["start"],
      code: ["class"],
      th: ["align"],
      td: ["align"],
      input: ["type", "checked", "disabled"],
      span: ["class"]
    },
    allowedClasses: {
      code: ["language-*"],
      span: ["kbn-external-label", "kbn-remote-image-label"]
    },
    allowedSchemes: ["https", "http", "mailto"],
    allowedSchemesByTag: { img: allowStagedImages ? ["https", "data"] : ["https"] },
    allowProtocolRelative: false,
    transformTags: {
      img(_tag, attributes) {
        const source = attributes.src ?? "";
        if (mapLocalAsset && source.startsWith("/api/asset/")) {
          const mapped = mapLocalAsset(source);
          return mapped
            ? { tagName: "img", attribs: { ...attributes, src: mapped } }
            : { tagName: "span", attribs: {}, text: attributes.alt ?? "" };
        }
        const stagedSource = source.replace(/#kbn-image\.[a-z0-9_-]+\.[0-9a-f]{64}$/i, "");
        if (allowStagedImages && STAGED_IMAGE_PATH.test(source)) {
          return { tagName: "img", attribs: { ...attributes, src: mapStagedImage ? mapStagedImage(stagedSource) : stagedSource } };
        }
        if (source.startsWith("/api/asset/") || (allowExternalImages === true && isHttpsUrl(source)) ||
            (allowStagedImages && INLINE_IMAGE.test(stagedSource))) {
          return { tagName: "img", attribs: INLINE_IMAGE.test(stagedSource) ? { ...attributes, src: stagedSource } : attributes };
        }
        return { tagName: "span", attribs: {}, text: attributes.alt ?? "" };
      },
      input(_tag, attributes) {
        const checkbox = { type: "checkbox", disabled: "" };
        if (Object.hasOwn(attributes, "checked")) checkbox.checked = "";
        return { tagName: "input", attribs: checkbox };
      }
    }
  });
}

function stagedImageSources(source) {
  const images = new Set();
  parser.walkTokens(parser.lexer(source), (token) => {
    if (token.type === "image" && (/^data:/i.test(token.href) || STAGED_IMAGE_PATH.test(token.href))) images.add(token.href);
  });
  return images;
}

function localImageSources(source) {
  const images = new Set();
  parser.walkTokens(parser.lexer(source), (token) => {
    if (token.type === "image" && (token.href.startsWith("/api/asset/") || STAGED_IMAGE_PATH.test(token.href))) {
      images.add(token.href);
    }
  });
  return images;
}

function isHttpsUrl(value) {
  try {
    return /^https:\/\//i.test(value) && new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

module.exports = { renderMarkdown, stagedImageSources, localImageSources, STAGED_IMAGE_PATH };
