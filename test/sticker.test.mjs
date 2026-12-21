/**
 * A native sticker is a stickerMessage, not a picture. These pin the outgoing
 * content, the WebP-only rule, the no-caption rule and the draft preview.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { assertStickerMedia, captionTravels, mediaContent } from "../dist/outgoing-media.js";
import { draftStub } from "./helpers.mjs";

const flags = { asDocument: false, asVoice: false, asGif: false, asSticker: true };

test("as_sticker sends a WebP as a native sticker and never with a caption", () => {
  const webp = { buffer: Buffer.from("RIFF....WEBP"), mimetype: "image/webp", filename: "13-hermes.webp" };
  assert.deepEqual(mediaContent(webp, { ...flags, caption: "not sent" }), { sticker: webp.buffer });
  assert.equal(captionTravels("image/webp", flags), false);
});

test("only a WebP can be a sticker; anything else is refused in the words send_message takes", () => {
  const webp = { buffer: Buffer.from("RIFF....WEBP"), mimetype: "image/webp", filename: "13-hermes.webp" };
  assert.doesNotThrow(() => assertStickerMedia(webp, true));
  const png = { buffer: Buffer.from("PNG"), mimetype: "image/png", filename: "a.png" };
  assert.throws(
    () => assertStickerMedia(png, true),
    (err) => {
      assert.equal(err.code, "MEDIA_UNAVAILABLE");
      assert.match(err.message, /^as: "sticker" needs a WebP image, not image\/png/);
      return true;
    }
  );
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
