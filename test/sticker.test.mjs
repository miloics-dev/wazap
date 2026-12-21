/**
 * A native sticker is a stickerMessage, not a picture. These pin the outgoing
 * content, the WebP-only rule, the no-caption rule and the draft preview.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";

import { captionTravels, mediaContent } from "../dist/outgoing-media.js";
import { draftStub } from "./helpers.mjs";

const flags = { asDocument: false, asVoice: false, asGif: false, asSticker: true };
const frame = (background) => sharp({ create: { width: 512, height: 512, channels: 3, background } });
const webp = (buffer) => ({ buffer, mimetype: "image/webp", filename: "sticker.webp" });

test("a WebP remains an image unless sent as a sticker, which carries no caption", async () => {
  for (const lossless of [false, true]) {
    const bytes = await frame("#007766").webp({ lossless }).toBuffer();
    assert.deepEqual(mediaContent(webp(bytes), { ...flags, caption: "not sent" }), { sticker: bytes });
    assert.deepEqual(mediaContent(webp(bytes), { ...flags, asSticker: false, caption: "photo" }), { image: bytes, caption: "photo" });
  }
  assert.equal(captionTravels("image/webp", flags), false);
});

test("a WebP animation is marked as an animated sticker", async () => {
  const frames = await Promise.all(["red", "green"].map((color) => frame(color).png().toBuffer()));
  const bytes = await sharp(frames, { join: { animated: true } }).webp().toBuffer();
  assert.deepEqual(mediaContent(webp(bytes), flags), { sticker: bytes, isAnimated: true });
  // Keep the frame header but remove its image.
  bytes.fill(0, bytes.indexOf("ANMF") + 8 + 16);
  assert.throws(() => mediaContent(webp(bytes), flags), { code: "MEDIA_UNAVAILABLE" });
});

test("a WebP signature alone, a truncated file or an empty image cannot be a sticker", async () => {
  for (const lossless of [false, true]) {
    const bytes = await frame("blue").webp({ lossless }).toBuffer();
    const empty = Buffer.from(bytes).fill(0, 20); // Keep the RIFF and VP8 or VP8L chunk headers and both lengths.
    for (const buffer of [Buffer.from("RIFF....WEBP"), bytes.subarray(0, -1), empty]) {
      assert.throws(() => mediaContent(webp(buffer), flags), { code: "MEDIA_UNAVAILABLE", message: /^as: "sticker" needs/ });
    }
  }
});

test("the draft preview says sticker", () => {
  const store = draftStub();
  const to = { chat_id: "40722123456@s.whatsapp.net", name: "Ana", number: "40722123456" };
  const view = store.view(
    store.put(to, {
      kind: "media",
      chatId: to.chat_id,
      source: { file_path: "/tmp/13-hermes.webp" },
      asDocument: false,
      asVoice: false,
      asGif: false,
      asSticker: true,
    })
  );
  assert.match(view.preview, /\[sticker\] 13-hermes\.webp/);
});
