import type { SupportChatMessage } from "./api";

type ImageMime = NonNullable<SupportChatMessage["image"]>["mimeType"];
export type SupportUpload = { data: string; mimeType: ImageMime };
export type DraftImage = { name: string; src: string; upload: SupportUpload };
export const acceptedSupportImages = "image/png,image/jpeg,image/webp";

export async function prepareSupportImage(file: File): Promise<DraftImage> {
  if (!acceptedSupportImages.split(",").includes(file.type)) throw new Error("Choose a PNG, JPEG, or WebP image.");
  if (!file.size || file.size > 2 * 1024 * 1024) throw new Error("Choose an image up to 2 MB.");
  const src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Couldn’t read this image. Choose another one."));
    reader.readAsDataURL(file);
  });
  const image = new Image();
  image.src = src;
  try { await image.decode(); } catch { throw new Error("Couldn’t open this image. Choose another one."); }
  if (!image.naturalWidth || !image.naturalHeight || Math.max(image.naturalWidth, image.naturalHeight) > 8192 ||
      image.naturalWidth * image.naturalHeight > 16777216) throw new Error("Choose an image up to 16 megapixels and 8,192 pixels per side.");
  return { name: file.name || "Screenshot", src, upload: { data: src.substring(src.indexOf(",") + 1), mimeType: file.type as ImageMime } };
}
