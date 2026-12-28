// Effectful screenshot post-processing kept out of executor.js: CSS-pixel downscale in the worker.

/** Resize a base64 screenshot from device pixels to CSS pixels; returns new base64 data. */
export async function downscaleToCss(data, format, dpr, quality) {
  const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: `image/${format}` }));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width / dpr)), Math.max(1, Math.round(bitmap.height / dpr)));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close();
  const output = new Uint8Array(await (await canvas.convertToBlob({ type: `image/${format}`, quality: (quality ?? 90) / 100 })).arrayBuffer());
  let binary = ''; for (let i = 0; i < output.length; i += 32768) binary += String.fromCharCode(...output.subarray(i, i + 32768));
  return btoa(binary);
}
