const path = require("node:path");
const { timingSafeEqual } = require("node:crypto");
const { stagedImageSources, STAGED_IMAGE_PATH } = require("../services/markdown-service");

const IMAGE_DEFINITION = /^ {0,3}\[(attachment-[a-z0-9-]+)\]:[ \t]+<(\/api\/staged-image\/[^>\r\n]+)>[ \t]*$/gim;
const UNAVAILABLE = "This staged image is unavailable for these article restrictions. Remove it or choose it again.";

async function collectStagedImages(contentMarkdown, config, proof, findStage) {
  const markdown = String(contentMarkdown ?? "");
  const sources = stagedImageSources(markdown);
  const definitions = [...markdown.matchAll(IMAGE_DEFINITION)];
  const appendixStart = markdown.lastIndexOf("\n\n[kbn-staged-images]: <about:blank>\n");
  if (appendixStart >= 0 && definitions.some((definition) =>
    definition.index > appendixStart && !sources.has(definition[2]))) {
    return { ok: false, message: "Place staged images outside code blocks before saving." };
  }
  if (!sources.size) return { ok: true, content: markdown, images: [] };
  const images = [];
  let totalBytes = 0;
  for (const source of sources) {
    const matches = definitions.filter((definition) => definition[2] === source);
    if (matches.length !== 1) {
      return { ok: false, message: "Reinsert the staged image using the editor before saving." };
    }
    const identity = STAGED_IMAGE_PATH.exec(source)?.[1];
    const image = identity && proof ? await findStage(identity) : null;
    if (!image || !verifyImage(source, image, proof)) return { ok: false, message: UNAVAILABLE };
    if (image.size > Math.min(config.approvals.maxInlineImageBytes, config.uploads.maxImageBytes)) {
      return { ok: false, message: "Inline image exceeds the maximum image size." };
    }
    totalBytes += image.size;
    if (totalBytes > config.approvals.maxInlineTotalBytes) {
      return { ok: false, message: "Inline images exceed the total allowed size." };
    }
    images.push({ definition: matches[0], image });
  }
  return { ok: true, content: markdown, images };
}

async function validateStagedMarkdown(contentMarkdown, config, proof, findStage) {
  const result = await collectStagedImages(contentMarkdown, config, proof, findStage);
  return result.ok ? { ok: true, content: result.content } : result;
}

function signImageReference(id, flagIds, sign) {
  const flags = Buffer.from(JSON.stringify([...new Set(flagIds)].sort())).toString("base64url");
  return "/api/staged-image/" + id + "#kbn-image." + flags + "." + sign(flags, id);
}

function verifyImage(source, image, proof) {
  const flags = JSON.parse(image.flag_ids);
  if (!flags.every((id) => proof.flagIds.has(id))) return false;
  const expected = signImageReference(image.id, flags, proof.sign);
  return source.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(source));
}

async function materializeInlineImagesForApproval({ kbPath, contentMarkdown, kbAdminService, config, proof, findStage }) {
  const staged = await collectStagedImages(contentMarkdown, config, proof, findStage);
  if (!staged.ok) return staged;
  let output = staged.content;
  const assetSources = [];
  for (const { definition, image } of staged.images.sort((left, right) => right.definition.index - left.definition.index)) {
    const upload = await kbAdminService.linkStagedImage(kbPath, image);
    if (!upload.ok) return upload;
    const filename = upload.filename;
    assetSources.push(filename);
    output = output.slice(0, definition.index) + "[" + definition[1] + "]: </api/asset/" + filename + ">" +
      output.slice(definition.index + definition[0].length);
  }
  const appendix = /\n\[kbn-staged-images\]: <about:blank>\n(?=(?:\[attachment-[a-z0-9-]+\]: <\/api\/asset\/[^>\r\n]+>\n?)+$)/i;
  return { ok: true, content: output.replace(appendix, "\n"), converted: staged.images.length, assetSources };
}

function normalizePendingImageDeletes(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map((entry) => String(entry || "").trim()).filter(Boolean).map((entry) => path.basename(entry)).filter(Boolean))];
}

module.exports = { materializeInlineImagesForApproval, normalizePendingImageDeletes, validateStagedMarkdown, signImageReference };
