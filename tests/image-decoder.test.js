const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");
const { decodeImage, MAX_IMAGE_BYTES } = require("../server/services/image-decoder");

const pixels = { create: { width: 8, height: 8, channels: 3, background: "#730dc1" } };

test("decodes and re-encodes all supported raster formats", async () => {
  for (const format of ["png", "jpeg", "gif", "webp"]) {
    const original = await sharp(pixels).toFormat(format).toBuffer();
    const result = await decodeImage(original);
    assert.equal(result.ok, true, format);
    assert.equal(result.type, "image/" + format);
    const metadata = await sharp(result.buffer).metadata();
    assert.equal(metadata.format, format);
    assert.equal(metadata.width, 8);
    assert.equal(metadata.height, 8);
  }
});

test("rejects unsupported, malformed, oversized and excessively large images", async () => {
  const png = await sharp(pixels).png().toBuffer();
  const malformed = Buffer.concat([png.subarray(0, 12), png.subarray(-12)]);
  const tooManyPixels = await sharp({
    create: { width: 4097, height: 4097, channels: 3, background: "#333333" }
  }).png().toBuffer();
  for (const input of [
    Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' />"),
    Buffer.from("MZ - synthetic non-image data"),
    Buffer.alloc(MAX_IMAGE_BYTES + 1),
    malformed,
    Buffer.concat([png, Buffer.from("trailing data")]),
    tooManyPixels
  ]) assert.equal((await decodeImage(input)).ok, false);
});

test("removes embedded image metadata", async () => {
  const jpeg = await sharp(pixels).withExif({ IFD0: { ImageDescription: "private fixture note" } }).jpeg().toBuffer();
  assert.ok((await sharp(jpeg).metadata()).exif);
  const result = await decodeImage(jpeg);
  assert.equal(result.ok, true);
  assert.equal((await sharp(result.buffer).metadata()).exif, undefined);
});
