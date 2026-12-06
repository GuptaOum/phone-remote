package com.phoneremote;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.security.GeneralSecurityException;
import java.text.Normalizer;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Encrypted server storage (phone side). See docs/E2EE.md.
 *
 * The browser's half is client/src/e2e/vault.js. Java with no Android imports,
 * so client/test/vault.test.js can check that the two sides agree.
 */
public final class VaultCrypto {
    private static final String VERSION = "phr-vault1";
    private static final int MIN_ITERATIONS = 600000;
    private static final int CHUNK = 1024 * 1024;
    private static final int TAG = 16;
    private static final int MAX_NAME = 160;
    private static final byte[] MAGIC = E2eCrypto.utf8("PHRVLT1\n");
    public static final String PREFIX = "e1~";

    private final byte[] master;
    private final SecretKeySpec nameKey;
    private final byte[] nameNonce;

    public VaultCrypto(byte[] master) throws GeneralSecurityException {
        this.master = master;
        byte[] salt = E2eCrypto.utf8(VERSION);
        nameKey = new SecretKeySpec(derive(salt, "name key"), "AES");
        nameNonce = derive(salt, "name nonce");
    }

    private byte[] derive(byte[] salt, String info) throws GeneralSecurityException {
        return E2eCrypto.hkdf(master, salt, E2eCrypto.utf8(VERSION + " " + info), 32);
    }

    private static Cipher cipher(int mode, SecretKeySpec key, byte[] iv) throws GeneralSecurityException {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(mode, key, new GCMParameterSpec(128, iv));
        return c;
    }

    /** The storage key. Throws when the password is wrong. Slow on purpose. */
    public static byte[] unlock(String id, String password, byte[] salt, int iterations, byte[] wrapped)
            throws GeneralSecurityException {
        // The server must not be able to make guessing cheap, nor hang the phone.
        if (iterations < MIN_ITERATIONS || iterations > 10 * MIN_ITERATIONS || wrapped.length < 12 + TAG) {
            throw new GeneralSecurityException("bad vault");
        }
        // PBKDF2 by hand (32 bytes are one block): Android 7 lacks the SHA-256 one.
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(E2eCrypto.utf8(Normalizer.normalize(password, Normalizer.Form.NFKC)), "HmacSHA256"));
        mac.update(salt);
        byte[] u = mac.doFinal(new byte[] {0, 0, 0, 1});
        byte[] t = u.clone();
        for (int i = 1; i < iterations; i++) {
            mac.update(u);
            u = mac.doFinal();
            for (int k = 0; k < t.length; k++) t[k] ^= u[k];
        }
        Cipher c = cipher(Cipher.DECRYPT_MODE, new SecretKeySpec(t, "AES"), Arrays.copyOf(wrapped, 12));
        c.updateAAD(E2eCrypto.utf8(VERSION + "|" + id + "|password"));
        return c.doFinal(wrapped, 12, wrapped.length - 12);
    }

    // ── Names ───────────────────────────────────────────────────────────────

    public String lockName(String name) throws GeneralSecurityException {
        byte[] plain = E2eCrypto.utf8(fitName(name));
        byte[] iv = Arrays.copyOf(E2eCrypto.hmac(nameNonce, plain), 12);
        byte[] box = cipher(Cipher.ENCRYPT_MODE, nameKey, iv).doFinal(plain);
        byte[] all = Arrays.copyOf(iv, 12 + box.length);
        System.arraycopy(box, 0, all, 12, box.length);
        return PREFIX + toUrl(all);
    }

    /** Throws when it was not locked with this key. */
    public String openName(String locked) throws GeneralSecurityException {
        byte[] b = fromUrl(locked.substring(PREFIX.length()));
        if (b.length < 12 + TAG) throw new GeneralSecurityException("bad name");
        byte[] plain = cipher(Cipher.DECRYPT_MODE, nameKey, Arrays.copyOf(b, 12)).doFinal(b, 12, b.length - 12);
        return new String(plain, java.nio.charset.Charset.forName("UTF-8"));
    }

    private static int size(String s) { return E2eCrypto.utf8(s).length; }

    private static String fitName(String name) {
        if (size(name) <= MAX_NAME) return name;
        int dot = name.lastIndexOf('.');
        String ext = dot > 0 && size(name.substring(dot)) <= 20 ? name.substring(dot) : "";
        String stem = ext.isEmpty() ? name : name.substring(0, dot);
        while (size(stem + ext) > MAX_NAME) stem = stem.substring(0, stem.offsetByCodePoints(stem.length(), -1));
        return stem + ext;
    }

    // ── Files ───────────────────────────────────────────────────────────────

    private SecretKeySpec fileKey(byte[] salt, String locked) throws GeneralSecurityException {
        return new SecretKeySpec(derive(salt, "file|" + locked), "AES");
    }

    // The last piece is marked, so a file that was cut short does not pass as whole.
    private static byte[] nonce(long i, boolean last) {
        return ByteBuffer.allocate(12).putInt(last ? 1 << 24 : 0).putLong(i).array();
    }

    public void lockFile(InputStream in, OutputStream out, String locked) throws GeneralSecurityException, IOException {
        byte[] salt = E2eCrypto.randomBytes(16);
        SecretKeySpec key = fileKey(salt, locked);
        out.write(MAGIC);
        out.write(salt);
        pieces(in, out, key, Cipher.ENCRYPT_MODE, CHUNK);
    }

    /**
     * Throws when the file was altered, cut short, swapped or is not ours. What
     * was written by then must be thrown away.
     */
    public void openFile(InputStream in, OutputStream out, String locked) throws GeneralSecurityException, IOException {
        byte[] head = new byte[MAGIC.length + 16];
        if (fill(in, head) < head.length || !Arrays.equals(Arrays.copyOf(head, MAGIC.length), MAGIC)) {
            throw new GeneralSecurityException("not an encrypted file");
        }
        pieces(in, out, fileKey(Arrays.copyOfRange(head, MAGIC.length, head.length), locked), Cipher.DECRYPT_MODE, CHUNK + TAG);
    }

    private static void pieces(InputStream in, OutputStream out, SecretKeySpec key, int mode, int size)
            throws GeneralSecurityException, IOException {
        byte[] cur = new byte[size];
        byte[] next = new byte[size];
        int n = fill(in, cur);
        for (long i = 0; ; i++) {
            int ahead = fill(in, next);
            out.write(cipher(mode, key, nonce(i, ahead == 0)).doFinal(cur, 0, n));
            if (ahead == 0) return;
            byte[] t = cur; cur = next; next = t;
            n = ahead;
        }
    }

    /** Fills the buffer; less only at the end of the stream. */
    private static int fill(InputStream in, byte[] buf) throws IOException {
        int n = 0;
        while (n < buf.length) {
            int r = in.read(buf, n, buf.length - n);
            if (r < 0) break;
            n += r;
        }
        return n;
    }

    // ── base64url (java.util.Base64 needs Android 8) ────────────────────────

    private static final String B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

    private static String toUrl(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (int bit = 0; bit < b.length * 8; bit += 6) {
            int at = bit / 8;
            int two = (b[at] & 255) << 8 | (at + 1 < b.length ? b[at + 1] & 255 : 0);
            s.append(B64.charAt(two >> (10 - bit % 8) & 63));
        }
        return s.toString();
    }

    private static byte[] fromUrl(String s) throws GeneralSecurityException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int acc = 0;
        int bits = 0;
        for (int i = 0; i < s.length(); i++) {
            int v = B64.indexOf(s.charAt(i));
            if (v < 0) throw new GeneralSecurityException("bad name");
            acc = (acc << 6 | v) & 0xFFFF;
            bits += 6;
            if (bits >= 8) { bits -= 8; out.write(acc >> bits & 255); }
        }
        return out.toByteArray();
    }
}
