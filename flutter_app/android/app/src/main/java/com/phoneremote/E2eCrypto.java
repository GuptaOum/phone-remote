package com.phoneremote;

import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.charset.Charset;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECFieldFp;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * End-to-end encryption primitives (phone side). See docs/E2EE.md.
 *
 * The browser's half is client/src/e2e/crypto.js. Java with no Android
 * imports, so client/test/e2e.test.js can compile this very file on any
 * machine and check that the two sides agree.
 */
public final class E2eCrypto {
    private static final String VERSION = "phr-e2e1";
    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final SecureRandom RNG = new SecureRandom();

    private E2eCrypto() {}

    public static byte[] randomBytes(int n) {
        byte[] b = new byte[n];
        RNG.nextBytes(b);
        return b;
    }

    // ── Keys ────────────────────────────────────────────────────────────────

    public static KeyPair newKeyPair() throws GeneralSecurityException {
        KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
        g.initialize(new ECGenParameterSpec("secp256r1"), RNG);
        return g.generateKeyPair();
    }

    public static KeyPair parseKeyPair(byte[] pkcs8, byte[] x509) throws GeneralSecurityException {
        KeyFactory f = KeyFactory.getInstance("EC");
        return new KeyPair(f.generatePublic(new X509EncodedKeySpec(x509)), f.generatePrivate(new PKCS8EncodedKeySpec(pkcs8)));
    }

    /** 65 bytes: 0x04, X, Y. */
    public static byte[] rawPublic(PublicKey key) {
        ECPoint w = ((ECPublicKey) key).getW();
        byte[] out = new byte[65];
        out[0] = 4;
        putCoordinate(w.getAffineX(), out, 1);
        putCoordinate(w.getAffineY(), out, 33);
        return out;
    }

    private static void putCoordinate(BigInteger v, byte[] out, int at) {
        byte[] b = v.toByteArray(); // may have a leading zero, may be short
        int from = Math.max(0, b.length - 32);
        int len = b.length - from;
        System.arraycopy(b, from, out, at + 32 - len, len);
    }

    private static ECParameterSpec p256;

    private static synchronized ECParameterSpec p256() throws GeneralSecurityException {
        // AlgorithmParameters("EC") needs Android 8; a fresh key has them too.
        if (p256 == null) p256 = ((ECPublicKey) newKeyPair().getPublic()).getParams();
        return p256;
    }

    /** Throws unless the bytes are a point on P-256 (an off-curve point leaks the private key). */
    public static PublicKey parsePublic(byte[] raw) throws GeneralSecurityException {
        if (raw.length != 65 || raw[0] != 4) throw new GeneralSecurityException("bad public key");
        BigInteger x = new BigInteger(1, Arrays.copyOfRange(raw, 1, 33));
        BigInteger y = new BigInteger(1, Arrays.copyOfRange(raw, 33, 65));
        ECParameterSpec c = p256();
        BigInteger p = ((ECFieldFp) c.getCurve().getField()).getP();
        BigInteger right = x.pow(3).add(c.getCurve().getA().multiply(x)).add(c.getCurve().getB()).mod(p);
        if (x.compareTo(p) >= 0 || y.compareTo(p) >= 0 || !y.multiply(y).mod(p).equals(right)) {
            throw new GeneralSecurityException("public key is not on the curve");
        }
        return KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(new ECPoint(x, y), c));
    }

    private static byte[] ecdh(PrivateKey mine, PublicKey theirs) throws GeneralSecurityException {
        KeyAgreement a = KeyAgreement.getInstance("ECDH");
        a.init(mine);
        a.doPhase(theirs, true);
        return a.generateSecret();
    }

    // ── Hashing ─────────────────────────────────────────────────────────────

    /** SHA-256 over a label and length-prefixed parts, so no two inputs collide. */
    public static byte[] transcript(String label, byte[]... parts) throws GeneralSecurityException {
        MessageDigest d = MessageDigest.getInstance("SHA-256");
        byte[] l = utf8(VERSION + " " + label);
        d.update(ByteBuffer.allocate(4).putInt(l.length).array());
        d.update(l);
        for (byte[] p : parts) {
            d.update(ByteBuffer.allocate(4).putInt(p.length).array());
            d.update(p);
        }
        return d.digest();
    }

    public static byte[] utf8(String s) { return s.getBytes(UTF8); }

    static byte[] hmac(byte[] key, byte[]... parts) throws GeneralSecurityException {
        Mac m = Mac.getInstance("HmacSHA256");
        m.init(new SecretKeySpec(key, "HmacSHA256"));
        for (byte[] p : parts) m.update(p);
        return m.doFinal();
    }

    static byte[] hkdf(byte[] ikm, byte[] salt, byte[] info, int length) throws GeneralSecurityException {
        byte[] prk = hmac(salt, ikm);
        byte[] out = new byte[length];
        byte[] t = new byte[0];
        for (int at = 0, i = 1; at < length; i++) {
            t = hmac(prk, t, info, new byte[] {(byte) i});
            int n = Math.min(t.length, length - at);
            System.arraycopy(t, 0, out, at, n);
            at += n;
        }
        return out;
    }

    /** Short id of a browser's identity key (16 bytes). */
    public static byte[] keyId(byte[] pub) throws GeneralSecurityException {
        return Arrays.copyOf(transcript("key id", pub), 16);
    }

    // ── Pairing: a 6-digit code both screens show ───────────────────────────

    public static boolean commitMatches(byte[] commit, String pid, byte[] browserPub, byte[] browserNonce)
            throws GeneralSecurityException {
        return MessageDigest.isEqual(commit, transcript("commit", utf8(pid), browserPub, browserNonce));
    }

    public static String pairCode(String deviceId, String pid, byte[] browserPub, byte[] phonePub,
                                  byte[] browserNonce, byte[] phoneNonce) throws GeneralSecurityException {
        byte[] h = transcript("pair", utf8(deviceId), utf8(pid), browserPub, phonePub, browserNonce, phoneNonce);
        String n = new BigInteger(1, Arrays.copyOf(h, 8)).mod(BigInteger.valueOf(1000000)).toString();
        return "000000".substring(n.length()) + n;
    }

    /** The phone shows this once it accepted; the browser checks it against its own. */
    public static String confirmCode(String deviceId, String pid, byte[] browserPub, byte[] phonePub,
                                     byte[] browserNonce, byte[] phoneNonce) throws GeneralSecurityException {
        byte[] h = transcript("pair ok", utf8(deviceId), utf8(pid), browserPub, phonePub, browserNonce, phoneNonce);
        String n = new BigInteger(1, Arrays.copyOf(h, 8)).mod(BigInteger.valueOf(1000000)).toString();
        return "000000".substring(n.length()) + n;
    }

    // ── Session ─────────────────────────────────────────────────────────────

    /** AES-256-GCM both ways, one key per direction, nonce = message counter. */
    public static final class Channel {
        public final String sid;
        /** Proves to the browser that this phone derived the same keys. */
        public final byte[] mac;
        private final SecretKeySpec sendKey;
        private final SecretKeySpec recvKey;
        private long sent;
        private long received;

        /** Phone side of the handshake; see deriveSession in crypto.js. */
        public Channel(String deviceId, String sid, KeyPair identity, KeyPair ephemeral,
                       byte[] browserIdentity, byte[] browserEphemeral) throws GeneralSecurityException {
            this.sid = sid;
            PublicKey bi = parsePublic(browserIdentity);
            PublicKey be = parsePublic(browserEphemeral);
            byte[] th = transcript("session", utf8(deviceId), utf8(sid), browserIdentity,
                    rawPublic(identity.getPublic()), browserEphemeral, rawPublic(ephemeral.getPublic()));
            ByteArrayOutputStream ikm = new ByteArrayOutputStream(128);
            for (byte[] dh : new byte[][] {
                    ecdh(identity.getPrivate(), bi),
                    ecdh(identity.getPrivate(), be),
                    ecdh(ephemeral.getPrivate(), bi),
                    ecdh(ephemeral.getPrivate(), be)}) {
                ikm.write(dh, 0, dh.length);
            }
            byte[] okm = hkdf(ikm.toByteArray(), th, utf8(VERSION + " keys"), 96);
            recvKey = new SecretKeySpec(okm, 0, 32, "AES");
            sendKey = new SecretKeySpec(okm, 32, 32, "AES");
            mac = hmac(Arrays.copyOfRange(okm, 64, 96), utf8("phone confirm"), th);
        }

        private Cipher cipher(int mode, SecretKeySpec key, long n, String dir) throws GeneralSecurityException {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(mode, key, new GCMParameterSpec(128, ByteBuffer.allocate(12).putInt(0).putLong(n).array()));
            c.updateAAD(utf8(VERSION + "|" + sid + "|" + dir));
            return c;
        }

        /**
         * Messages must reach the socket in the order they were sealed: hold
         * this object's lock from seal() until the message is sent.
         */
        public synchronized Sealed seal(byte[] json, byte[] bytes, int bytesLen) throws GeneralSecurityException {
            long n = ++sent;
            ByteBuffer plain = ByteBuffer.allocate(4 + json.length + bytesLen);
            plain.putInt(json.length).put(json).put(bytes, 0, bytesLen);
            return new Sealed(n, cipher(Cipher.ENCRYPT_MODE, sendKey, n, "p2b").doFinal(plain.array()));
        }

        /** Throws when the message was altered, replayed or is not for this session. */
        public synchronized Opened open(long n, byte[] box) throws GeneralSecurityException {
            if (n <= received) throw new GeneralSecurityException("replayed message");
            byte[] plain = cipher(Cipher.DECRYPT_MODE, recvKey, n, "b2p").doFinal(box);
            received = n;
            if (plain.length < 4) throw new GeneralSecurityException("bad message");
            int len = ByteBuffer.wrap(plain).getInt();
            if (len < 0 || len > plain.length - 4) throw new GeneralSecurityException("bad message");
            return new Opened(new String(plain, 4, len, UTF8), Arrays.copyOfRange(plain, 4 + len, plain.length));
        }
    }

    public static final class Sealed {
        public final long n;
        public final byte[] box;
        Sealed(long n, byte[] box) { this.n = n; this.box = box; }
    }

    public static final class Opened {
        public final String json;
        public final byte[] bytes;
        Opened(String json, byte[] bytes) { this.json = json; this.bytes = bytes; }
    }
}
