import { MAX_CHAT_IMAGES, MAX_IMAGE_CHARS, MAX_IMAGE_EDGE } from '../../shared/chat-images';

export const ACCEPTED_IMAGES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

// Bound the cost of decoding a single source and discard metadata, animation
// and filenames. The preview is exactly the raster that will be sent.
export async function prepareImage(file: File) {
  if (!ACCEPTED_IMAGES.includes(file.type)) {
    throw new Error('Choose a PNG, JPEG, WebP or GIF image.');
  }
  if (file.size > 20 * 1024 * 1024) throw new Error('Choose an image smaller than 20 MB.');
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new Error('Could not open this image. Try a different file.');
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not prepare the image.');
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return encodeImage(canvas);
  } finally {
    bitmap.close();
  }
}

export function encodeImage(canvas: HTMLCanvasElement): string {
  const budget = MAX_IMAGE_CHARS / MAX_CHAT_IMAGES;
  const png = canvas.toDataURL();
  if (png.startsWith('data:image/png;') && png.length <= budget) return png;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.save();
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  }
  for (const quality of [0.92, 0.8, 0.6, 0.4]) {
    const jpeg = canvas.toDataURL('image/jpeg', quality);
    if (jpeg.startsWith('data:image/jpeg;') && jpeg.length <= budget) return jpeg;
  }
  throw new Error('This image is too large to send. Try cropping it first.');
}
