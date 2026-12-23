const sharp = require("sharp");

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 16 * 1024 * 1024;
const MAX_ACTIVE_DECODES = 2;
const TYPES = { jpeg: "jpg", png: "png", gif: "gif", webp: "webp" };
let active = 0;

function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

function hasExpectedEnd(bytes, format) {
  if (format === "png") {
    // Require IEND to be the final chunk, rather than allowing appended data.
    return bytes.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"));
  }
  if (format === "gif") return bytes.at(-1) === 0x3b;
  if (format === "jpeg") return bytes.at(-2) === 255 && bytes.at(-1) === 217;
  return bytes.readUInt32LE(4) + 8 === bytes.length;
}

async function decodeImage(bytes, limit = MAX_IMAGE_BYTES) {
  limit = Math.min(limit, MAX_IMAGE_BYTES);
  if (!Buffer.isBuffer(bytes) || !bytes.length) return { ok: false, message: "Choose an image first." };
  if (bytes.length > limit) return { ok: false, message: "Image exceeds the maximum size." };
  const format = imageFormat(bytes);
  if (!format) return { ok: false, message: "Choose a PNG, JPEG, GIF or WebP image." };
  if (!hasExpectedEnd(bytes, format)) return { ok: false, message: "The image is damaged or contains extra data." };
  if (active >= MAX_ACTIVE_DECODES) return { ok: false, message: "Image processing is busy. Try again." };

  active += 1;
  try {
    const image = sharp(bytes, {
      animated: format === "gif" || format === "webp",
      autoOrient: format === "jpeg",
      failOn: "warning",
      limitInputPixels: MAX_PIXELS,
      ignoreIcc: true
    });
    const metadata = await image.metadata();
    if (metadata.format !== format ||
        metadata.width * (metadata.pageHeight || metadata.height) * (metadata.pages || 1) > MAX_PIXELS) {
      return { ok: false, message: "The image dimensions or frame count are too large." };
    }
    // Decode every frame and write fresh raster bytes without carrying over metadata.
    const output = format === "jpeg" ? image.jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
      : format === "webp" ? image.webp({ lossless: true }) : image.toFormat(format);
    const clean = await output.timeout({ seconds: 8 }).toBuffer();
    if (clean.length > limit) return { ok: false, message: "The processed image exceeds the maximum size." };
    return { ok: true, buffer: clean, type: "image/" + format, extension: TYPES[format] };
  } catch {
    return { ok: false, message: "The image could not be decoded within the processing limits." };
  } finally {
    active -= 1;
  }
}

module.exports = { decodeImage, MAX_IMAGE_BYTES };
