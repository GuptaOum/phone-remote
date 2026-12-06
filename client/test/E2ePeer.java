import com.phoneremote.E2eCrypto;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.security.KeyPair;
import java.util.Base64;

/** Drives the phone's E2eCrypto for e2e.test.js: one command per line in, one reply out. */
public class E2ePeer {
    static byte[] d(String s) { return s.equals("-") ? new byte[0] : Base64.getDecoder().decode(s); }
    static String e(byte[] b) { return b.length == 0 ? "-" : Base64.getEncoder().encodeToString(b); }

    public static void main(String[] args) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in));
        KeyPair identity = E2eCrypto.newKeyPair();
        E2eCrypto.Channel ch = null;
        for (String line; (line = in.readLine()) != null; ) {
            String[] a = line.split(" ");
            String out;
            try {
                switch (a[0]) {
                    case "identity": out = e(E2eCrypto.rawPublic(identity.getPublic())); break;
                    case "reload": // what the phone does with a stored key
                        identity = E2eCrypto.parseKeyPair(identity.getPrivate().getEncoded(), identity.getPublic().getEncoded());
                        out = e(E2eCrypto.rawPublic(identity.getPublic())); break;
                    case "keyid": out = e(E2eCrypto.keyId(d(a[1]))); break;
                    case "parse": out = e(E2eCrypto.rawPublic(E2eCrypto.parsePublic(d(a[1])))); break;
                    case "commit": out = "" + E2eCrypto.commitMatches(d(a[1]), a[2], d(a[3]), d(a[4])); break;
                    case "code": out = E2eCrypto.pairCode(a[1], a[2], d(a[3]), E2eCrypto.rawPublic(identity.getPublic()), d(a[4]), d(a[5])); break;
                    case "hello": {
                        KeyPair eph = E2eCrypto.newKeyPair();
                        ch = new E2eCrypto.Channel(a[1], a[2], identity, eph, d(a[3]), d(a[4]));
                        out = e(E2eCrypto.rawPublic(eph.getPublic())) + " " + e(ch.mac); break;
                    }
                    case "seal": {
                        byte[] bytes = d(a[2]);
                        E2eCrypto.Sealed s = ch.seal(d(a[1]), bytes, bytes.length);
                        out = s.n + " " + e(s.box); break;
                    }
                    case "open": {
                        E2eCrypto.Opened o = ch.open(Long.parseLong(a[1]), d(a[2]));
                        out = e(E2eCrypto.utf8(o.json)) + " " + e(o.bytes); break;
                    }
                    default: out = "ERR unknown";
                }
            } catch (Exception ex) { out = "ERR " + ex.getMessage(); }
            System.out.println(out);
        }
    }
}
