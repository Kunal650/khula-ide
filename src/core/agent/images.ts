/** Pictures that the person attached. Each is a file of the session, so that saving the session stays quick. */
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { CoreError, type ImageType, type NewImage, type SentImage } from "../../shared/protocol.ts";
import type { Message, UserPart } from "../providers/types.ts";
import { writeAtomic } from "./store.ts";

export const MAX_IMAGES = 6;
const STARTS: Record<ImageType, (bytes: Buffer) => boolean> = {
  "image/png": (bytes) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  "image/gif": (bytes) => /^GIF8[79]a/.test(bytes.toString("latin1", 0, 6)),
  "image/webp": (bytes) => bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP",
};

const fileOf = (dir: string, id: string): string => path.join(dir, "images", id);

/** Checks all of them before it keeps the first. */
export async function keepImages(dir: string, images: readonly NewImage[]): Promise<SentImage[]> {
  if (images.length > MAX_IMAGES) throw new CoreError("bad-request", `A message can hold ${MAX_IMAGES} images at most.`);
  const checked = images.map(({ type, data }) => {
    const bytes = Buffer.from(data, "base64");
    if (!STARTS[type](bytes)) throw new CoreError("bad-request", "An attached file is not the kind of image it says it is.");
    return { id: randomUUID(), type, bytes };
  });
  for (const { id, bytes } of checked) await writeAtomic(fileOf(dir, id), bytes);
  return checked.map(({ id, type }) => ({ id, type }));
}

export async function dropImages(dir: string, images: readonly SentImage[]): Promise<void> {
  await Promise.all(images.map(({ id }) => rm(fileOf(dir, id), { force: true })));
}

export async function readImage(dir: string, { id, type }: SentImage): Promise<NewImage> {
  const bytes = await readFile(fileOf(dir, id)).catch(() => {
    throw new CoreError("not-found", "This image is gone.");
  });
  return { type, data: bytes.toString("base64") };
}

export const partsOf = (images: readonly SentImage[] | undefined): UserPart[] =>
  (images ?? []).map(({ id, type }) => ({ type: "image", id, mediaType: type }));

export const hasImages = (history: readonly Message[]): boolean =>
  history.some((message) => message.role === "user" && message.parts.some((part) => part.type === "image"));

/** Puts the content of the images in, or says in words that they are not there. */
export async function withImages(dir: string, history: Message[], accepted: boolean): Promise<Message[]> {
  const loaded = new Map<string, Promise<string | null>>();
  const load = (id: string, type: ImageType): Promise<string | null> => {
    if (!loaded.has(id)) loaded.set(id, readImage(dir, { id, type }).then((image) => image.data, () => null));
    return loaded.get(id)!;
  };
  return Promise.all(history.map(async (message): Promise<Message> => {
    if (message.role !== "user" || !message.parts.some((part) => part.type === "image")) return message;
    const parts = await Promise.all(message.parts.map(async (part): Promise<UserPart> => {
      if (part.type !== "image") return part;
      const data = accepted ? await load(part.id, part.mediaType) : null;
      if (data !== null) return { ...part, data };
      return { type: "text", text: `<khula-note>The person attached an image here, but ${accepted ? "its file is gone" : "this model does not accept images"}, so you cannot see it. Say so if it matters.</khula-note>` };
    }));
    return { role: "user", parts };
  }));
}
