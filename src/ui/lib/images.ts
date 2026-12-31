/** Makes pictures fit to send. Large ones are made smaller here, which models do anyway. */
import type { ImageType, NewImage } from "../../shared/protocol.ts";

const TYPES: ImageType[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** Of the longer side, in pixels. */
const MAX_SIDE = 1568;
/** What the core accepts is 5,000,000 characters of base64. */
const MAX_BYTES = 3_600_000;

export const isImage = (file: File): boolean => file.type.startsWith("image/");

function base64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, ""));
    reader.onerror = () => reject(new Error("The image could not be read."));
    reader.readAsDataURL(blob);
  });
}

/** Draws it anew, which also leaves out where and when a photo was taken. */
export async function prepareImage(file: File): Promise<NewImage> {
  const picture = await createImageBitmap(file).catch(() => { throw new Error(`${file.name || "This file"} is not an image that can be shown.`); });
  try {
    const known = TYPES.find((type) => type === file.type);
    const scale = Math.min(1, MAX_SIDE / Math.max(picture.width, picture.height));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(picture.width * scale)), Math.max(1, Math.round(picture.height * scale)));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This image could not be prepared.");
    context.drawImage(picture, 0, 0, canvas.width, canvas.height);
    // PNG keeps the text of screenshots sharp. A photo gets too large that way.
    let blob = known === "image/jpeg" ? null : await canvas.convertToBlob({ type: "image/png" });
    if (!blob || blob.size > MAX_BYTES) blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.88 });
    if (blob.size > MAX_BYTES) throw new Error("This image is too large, even after making it smaller.");
    return { type: blob.type as ImageType, data: await base64(blob) };
  } finally {
    picture.close();
  }
}

export const dataUrl = ({ type, data }: NewImage): string => `data:${type};base64,${data}`;
