export const MAX_CHAT_IMAGES = 4;
// Leave room in the 8 MiB relay frame for the JSON envelope and prompt.
export const MAX_IMAGE_CHARS = 6 * 1024 * 1024;
export const MAX_IMAGE_EDGE = 2048;

function validImage(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_IMAGE_CHARS) return false;
  const png = value.startsWith('data:image/png;base64,iVBORw0KGgo');
  const jpeg = value.startsWith('data:image/jpeg;base64,/9j/');
  if (!png && !jpeg) return false;
  const data = value.slice(value.indexOf(',') + 1);
  return data.length >= 32 && data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data);
}

export function validChatImages(images: unknown): images is string[] {
  if (!Array.isArray(images) || !images.length || images.length > MAX_CHAT_IMAGES) return false;
  let total = 0;
  for (const image of images) {
    if (!validImage(image)) return false;
    total += image.length;
    if (total > MAX_IMAGE_CHARS) return false;
  }
  return true;
}
