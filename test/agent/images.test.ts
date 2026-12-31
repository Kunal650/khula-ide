import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import type { Message, UserPart } from "../../src/core/providers/types.ts";
import { ProviderError } from "../../src/core/providers/types.ts";
import type { NewImage } from "../../src/shared/protocol.ts";
import { type Harness, harness, until } from "./helpers.ts";

const PNG: NewImage = { type: "image/png", data: Buffer.from("\x89PNG\r\n\x1a\n and more", "latin1").toString("base64") };
const parts = (messages: Message[]): UserPart[] => messages.flatMap((m) => (m.role === "user" ? m.parts : []));
const images = (h: Harness) => parts(h.provider.last.messages).filter((p) => p.type === "image");
const told = (h: Harness) => parts(h.provider.last.messages).map((p) => (p.type === "text" ? p.text : "")).join("\n");
const folder = async (h: Harness) => {
  const base = path.join(h.dataDir, "sessions");
  return path.join(base, (await readdir(base))[0]!, h.id);
};
const state = (h: Harness) => h.service["session.open"]({ id: h.id });
async function send(h: Harness, text: string, added: NewImage[] = []): Promise<void> {
  await h.service["session.send"]({ id: h.id, text, images: added });
  await until(async () => !(await state(h)).running);
}

test("the model gets the image, the session keeps it as a file, and the log names it", async () => {
  const h = await harness();
  await send(h, "", [PNG]);
  expect(images(h)).toMatchObject([{ mediaType: "image/png", data: PNG.data }]);
  await send(h, "And now?");
  expect(images(h)).toHaveLength(1);
  const item = (await state(h)).transcript[0]!;
  const [image] = item.type === "user" ? item.images! : [];
  expect(await h.service["session.image"]({ id: h.id, image: image!.id })).toEqual(PNG);
  expect(await readFile(path.join(await folder(h), "session.json"), "utf8")).not.toContain(PNG.data);
  const log = JSON.stringify(await h.service["session.activity"]({ id: h.id }));
  expect(log).toContain("attached png image");
  expect(log).not.toContain(PNG.data);
});

test("only images of this session can be read", async () => {
  const h = await harness();
  await send(h, "", [PNG]);
  for (const image of ["../session.json", "00000000-0000-4000-8000-000000000000"]) {
    await expect(Promise.resolve().then(() => h.service["session.image"]({ id: h.id, image }))).rejects.toThrow("no such image");
  }
});

test("what is not an image is refused, and nothing of the message is kept", async () => {
  const h = await harness();
  const text: NewImage = { type: "image/png", data: Buffer.from("<script>").toString("base64") };
  await expect(h.service["session.send"]({ id: h.id, text: "x", images: [PNG, text] })).rejects.toThrow("not the kind of image");
  expect((await state(h)).transcript).toEqual([]);
  expect(await readdir(path.join(await folder(h), "images")).catch(() => [])).toEqual([]);
});

test("a model that refuses images goes on without them, and a new image is tried again", async () => {
  const h = await harness();
  const refuse = () => { throw new ProviderError("bad-request", "image input is not supported"); };
  h.provider.steps.push(refuse, { text: "I cannot see it." });
  await send(h, "Look", [PNG]);
  expect(images(h)).toEqual([]);
  expect(told(h)).toContain("does not accept images");
  expect((await state(h)).transcript.some((i) => i.type === "notice" && i.text.includes("did not accept the attached image"))).toBe(true);
  const before = h.provider.requests.length;
  await send(h, "Go on");
  expect(h.provider.requests.length).toBe(before + 1);
  expect(images(h)).toEqual([]);
  await send(h, "This one?", [PNG]);
  expect(images(h)).toHaveLength(2);
});

test("an error that is not about images does not blame them", async () => {
  const h = await harness();
  const fail = () => { throw new ProviderError("bad-request", "max_tokens is wrong"); };
  h.provider.steps.push(fail, fail);
  await send(h, "Look", [PNG]);
  expect((await state(h)).transcript.some((i) => i.type === "notice" && i.text.includes("did not accept"))).toBe(false);
  await send(h, "Again");
  expect(images(h)).toHaveLength(1);
});
