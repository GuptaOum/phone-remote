/** The line to the phone broke: worth trying again when it is back. */
const lost = (message) => Object.assign(new Error(message), { lost: true });

/**
 * A file coming off the phone in pieces. Keep it between tries, and a try after
 * a dropped connection asks only for the pieces from `next()` on.
 */
class Pieces {
  #parts = [];
  #total = null;
  #bytes = 0;

  /** The first piece still missing. */
  next() {
    let i = 0;
    while (this.#parts[i]) i++;
    return i;
  }

  /** Take one pf_chunk. Returns the whole file once it is all here. */
  add({ index, total, done }, buffer, maxBytes) {
    const count = total || index + 1;
    if (this.#total !== null && this.#total !== count) { // half old and half new would be a broken file
      this.#parts = [];
      this.#total = null;
      this.#bytes = 0;
      throw lost('DOWNLOAD FAILED: the file changed on the phone meanwhile.');
    }
    this.#total = count;
    this.#bytes += buffer.length - (this.#parts[index]?.length || 0);
    this.#parts[index] = buffer;
    if (this.#bytes > maxBytes) throw new Error(`File exceeds the ${Math.round(maxBytes / 1048576)} MB limit.`);
    if (!done) return undefined;
    if (this.next() < count) throw lost(`DOWNLOAD FAILED: chunk ${this.next() + 1}/${count} was lost in transit (connection blip mid-stream).`);
    return Buffer.concat(this.#parts);
  }
}

module.exports = { Pieces, lost };
