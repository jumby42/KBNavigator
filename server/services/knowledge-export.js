const disk = require("node:fs/promises");
const path = require("node:path");
const { ZipFile } = require("yazl");
const { currentState } = require("../persistence/state-store");
const { stateRecords } = require("../persistence/state-records");
const { isLiveContentPath } = require("./content-access-service");
const { ownedAssetName, stableAttachmentName } = require("../utils/asset-paths");
const { formatMarkdown, markdownText, parseMarkdown } = require("./export-markdown");

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const ASSET_PREFIX = "/api/asset/";

class ExportLimitError extends Error {}

function portableName(label, number) {
  const slug = label.normalize("NFKD").replace(/\p{Mark}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .slice(0, 56).replace(/^-|-$/g, "");
  return String(number).padStart(4, "0") + (slug ? "-" + slug : "");
}

function localAsset(source) {
  if (!source.startsWith(ASSET_PREFIX)) return null;
  const encoded = source.slice(ASSET_PREFIX.length).split(/[?#]/, 1)[0];
  try {
    return { encoded, decoded: decodeURIComponent(encoded) };
  } catch {
    return null;
  }
}

function articleDestination(href, origin, paths, identities) {
  if (href.startsWith("#")) return /^#[^\s<>\\|]+$/.test(href) ? href : null;
  if (!href || /[\x00-\x20\x7f<>\\|]/.test(href)) return null;
  let url;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.origin !== origin) {
    const appLink = url.pathname.startsWith(ASSET_PREFIX) || url.pathname === "/api/node" ||
      (url.pathname === "/" && (url.searchParams.has("article") || url.searchParams.has("path")));
    return !appLink && /^https?:\/\//i.test(href) ? url.href : null;
  }
  if (url.pathname !== "/" && url.pathname !== "/api/node") return null;
  const id = url.searchParams.get("article");
  let filename;
  if (id !== null) {
    filename = UUID.test(id) ? identities.get(id) : null;
  } else {
    const relative = url.searchParams.get("path");
    if (!isLiveContentPath(relative)) return null;
    const normalized = relative.replaceAll("\\", "/");
    filename = paths.get(normalized) || paths.get(currentState().previousArticlePath(normalized));
  }
  return filename ? filename + url.hash.replaceAll("|", "%7C") : null;
}

async function buildKnowledgeExport({ kbService, contentAccessService, config, auth, origin, signal }) {
  const articles = [];
  const paths = new Map();
  const identities = new Map();
  const files = new Map();
  let bytes = 0;
  const checkSize = (size, count = files.size) => {
    signal.throwIfAborted();
    if (size > MAX_BYTES || count >= MAX_ENTRIES) throw new ExportLimitError();
  };
  const add = (filename, contents) => {
    const buffer = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
    checkSize(bytes + buffer.length);
    files.set(filename, buffer);
    bytes += buffer.length;
  };

  let sourceBytes = 0;
  for await (const article of kbService.readableSolutions(auth, signal)) {
    signal.throwIfAborted();
    const solution = path.join(article.absolute, "solution.md");
    sourceBytes += (await stateRecords.lstat(solution)).size;
    checkSize(sourceBytes, articles.length);
    const { recordId, bytes } = await stateRecords.readRevision(solution);
    const name = portableName(article.label, articles.length + 1);
    const filename = name + ".md";
    paths.set(article.path, filename);
    identities.set(recordId, filename);
    articles.push({ article, name, filename, source: bytes.toString("utf8") });
  }
  if (!articles.length) return null;

  const index = [
    "# Knowledge export",
    "Open the articles below in a Markdown viewer. Keep the extracted folders together so local links and images work.",
    "This copy contains published articles and included images. Access controls do not apply to the extracted files. Keep them private and share them only with authorized readers."
  ].join("\n\n");
  add("README.md", index + "\n\n" + articles.map(({ article, filename }) =>
    "- [" + markdownText(article.path) + "](articles/" + filename + ")").join("\n") + "\n");

  for (const { article, name, filename, source } of articles) {
    signal.throwIfAborted();
    const { tokens, references } = parseMarkdown(source);
    const attachmentLinks = new Map();
    const included = new Map();
    const localReferences = [...references].map((href) => ({ href, asset: localAsset(href) }))
      .filter(({ asset }) => asset && contentAccessService.isOwnedAssetSource(asset.encoded, article.path));
    const assets = localReferences.length
      ? await contentAccessService.currentAssets({ absolute: article.absolute, relative: article.path })
      : new Set();
    for (const { href, asset } of localReferences) {
      const assetName = ownedAssetName(asset.decoded, article.path);
      const extension = path.extname(assetName).toLowerCase().slice(1);
      if (!config.uploads.allowedImageExtensions.includes(extension) || !assets.has(article.path + "/" + assetName)) continue;
      if (!included.has(assetName)) {
        const absolute = path.join(article.absolute, assetName);
        const filePath = await stateRecords.resolveAttachment(absolute);
        if (!filePath) throw new Error("A referenced attachment could not be read.");
        const size = (await stateRecords.lstat(absolute)).size;
        checkSize(bytes + size);
        const label = stableAttachmentName.test(assetName) ? "image" : path.parse(assetName).name;
        const exported = "assets/" + name + "/" + portableName(label, included.size + 1) + "." + extension;
        add("articles/" + exported, await disk.readFile(filePath, { signal }));
        included.set(assetName, exported);
      }
      attachmentLinks.set(href, included.get(assetName));
    }
    const markdown = formatMarkdown(tokens, (href, image) => attachmentLinks.get(href) ||
      (image ? null : articleDestination(href, origin, paths, identities)));
    add("articles/" + filename, markdown);
  }

  // Send only a complete ZIP. Preparation stays inside the account request
  // gate, so permission and publication writes cannot race the snapshot.
  const zip = new ZipFile();
  for (const [filename, buffer] of files) zip.addBuffer(buffer, filename);
  zip.end();
  return Buffer.concat(await zip.outputStream.toArray({ signal }));
}

module.exports = { buildKnowledgeExport, ExportLimitError };
