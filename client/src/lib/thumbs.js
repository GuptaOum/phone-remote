const MAX = 640;

/** A small copy of a picture, as a blob: URL. */
export async function thumbnail(blob) {
  const img = await createImageBitmap(blob);
  const scale = Math.min(1, MAX / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  img.close();
  const small = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.82));
  if (!small) throw new Error('could not draw the picture');
  return URL.createObjectURL(small);
}

/** Thumbnails made one at a time, kept until clear(). */
export class Thumbs {
  #made = new Map(); // key -> promise of a URL, or of null
  #last = Promise.resolve();
  #round = 0;

  get(key, fetchBlob) {
    if (!this.#made.has(key)) {
      const round = this.#round;
      this.#last = this.#last.then(async () => {
        if (round !== this.#round) return null;
        const url = await thumbnail(await fetchBlob());
        if (round === this.#round) return url;
        URL.revokeObjectURL(url); // cleared meanwhile: keep nothing
        return null;
      }).catch(() => null);
      this.#made.set(key, this.#last);
    }
    return this.#made.get(key);
  }

  clear() {
    this.#round++;
    for (const made of this.#made.values()) made.then((url) => { if (url) URL.revokeObjectURL(url); });
    this.#made.clear();
  }
}
