/**
 * The little of `sharp` that routes/mcp.js uses (shrink a screenshot, spot a
 * blank one), in plain JavaScript. sharp is a native module, which cannot go
 * into the single helper file the plugin ships.
 */
const jpeg = require('jpeg-js');

/** Average each block of source pixels into one: sharp enough to read text. */
function shrink({ data, width, height }, maxWidth, maxHeight) {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  if (scale === 1) return { data, width, height };
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const top = Math.floor((y * height) / h);
    const bottom = Math.max(top + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x++) {
      const left = Math.floor((x * width) / w);
      const right = Math.max(left + 1, Math.floor(((x + 1) * width) / w));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = top; sy < bottom; sy++) {
        for (let i = (sy * width + left) * 4, end = (sy * width + right) * 4; i < end; i += 4) {
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
        }
      }
      const n = (bottom - top) * (right - left);
      const at = (y * w + x) * 4;
      out[at] = r / n;
      out[at + 1] = g / n;
      out[at + 2] = b / n;
      out[at + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

module.exports = function sharpLite(input) {
  const decode = () => jpeg.decode(input, { useTArray: true });
  let box = null;
  let quality = 70;
  const chain = {
    resize(width, height) {
      box = [width, height];
      return chain;
    },
    jpeg(options = {}) {
      quality = options.quality ?? quality;
      return chain;
    },
    async toBuffer() {
      const image = decode();
      return jpeg.encode(box ? shrink(image, ...box) : image, quality).data;
    },
    async stats() {
      const { data } = decode();
      const pixels = data.length / 4;
      const channels = [0, 1, 2].map((c) => {
        let sum = 0;
        let squares = 0;
        for (let i = c; i < data.length; i += 4) {
          sum += data[i];
          squares += data[i] * data[i];
        }
        const mean = sum / pixels;
        return { stdev: Math.sqrt(Math.max(0, squares / pixels - mean * mean)) };
      });
      return { channels };
    },
  };
  return chain;
};
