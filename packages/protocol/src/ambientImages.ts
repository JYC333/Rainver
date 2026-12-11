import { z } from "zod";
import { rasterImageMime } from "./filePreviews.js";

export const AMBIENT_IMAGE_MAX_CHARS = 700_000;
export const AMBIENT_SESSION_IMAGE_MAX_CHARS = 1_400_000;
export const AMBIENT_RECORD_MAX_IMAGES = 4;

export const AmbientImageSchema = z.object({
  mime_type: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  data: z.string().max(AMBIENT_IMAGE_MAX_CHARS),
}).strict().superRefine(({ mime_type, data }, ctx) => {
  if (ambientImageMime(data) !== mime_type) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid raster image encoding" });
  }
});
export type AmbientImage = z.infer<typeof AmbientImageSchema>;

export function ambientImageMime(data: string): AmbientImage["mime_type"] | null {
  if (!data || data.length > AMBIENT_IMAGE_MAX_CHARS || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    return null;
  }
  const bytes = Uint8Array.from(atob(data.slice(0, 32)), char => char.charCodeAt(0));
  return rasterImageMime(bytes);
}

/** Match inline data URLs and the base64 signatures from old imports. */
const inlineImagePattern = /!\[[^\]\r\n]*\]\(data:image\/[^\s,;]+;base64,([A-Za-z0-9+/=]*)\)?|data:image\/[^\s,;]+;base64,([A-Za-z0-9+/=]*)|(?<![A-Za-z0-9+/])((?:iVBORw0KGgo|\/9j\/|R0lGOD[dh]|UklGR)[A-Za-z0-9+/=]{24,})/gi;

export function splitAmbientImageText(text: string): { text: string; images: AmbientImage[]; omitted: boolean } {
  const images: AmbientImage[] = [];
  let omitted = false;
  const plain = text.replace(inlineImagePattern, (_match, markdown, url, bare) => {
    const data = markdown ?? url ?? bare;
    const mime = ambientImageMime(data);
    if (mime && images.length < AMBIENT_RECORD_MAX_IMAGES) images.push({ mime_type: mime, data });
    else omitted = true;
    return "";
  });
  return { text: plain, images, omitted };
}
