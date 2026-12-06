import com.phoneremote.VaultCrypto;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.Base64;

/** Drives the phone's VaultCrypto for vault.test.js: one command per line in, one reply out. */
public class VaultPeer {
    static byte[] d(String s) { return Base64.getDecoder().decode(s); }
    static String e(byte[] b) { return Base64.getEncoder().encodeToString(b); }
    static String text(String s) { return new String(d(s), java.nio.charset.StandardCharsets.UTF_8); }

    public static void main(String[] args) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in));
        VaultCrypto v = null;
        for (String line; (line = in.readLine()) != null; ) {
            String[] a = line.split(" ");
            String out = "ok";
            try {
                switch (a[0]) {
                    case "unlock": v = new VaultCrypto(VaultCrypto.unlock(a[1], text(a[2]), d(a[3]), Integer.parseInt(a[4]), d(a[5]))); break;
                    case "lockname": out = v.lockName(text(a[1])); break;
                    case "openname": out = e(v.openName(a[1]).getBytes("UTF-8")); break;
                    case "lockfile": case "openfile": { // src dst name
                        ByteArrayOutputStream o = new ByteArrayOutputStream();
                        ByteArrayInputStream i = new ByteArrayInputStream(Files.readAllBytes(Paths.get(text(a[1]))));
                        if (a[0].equals("lockfile")) v.lockFile(i, o, a[3]); else v.openFile(i, o, a[3]);
                        Files.write(Paths.get(text(a[2])), o.toByteArray()); break;
                    }
                    default: out = "ERR unknown";
                }
            } catch (Exception ex) { out = "ERR " + ex.getMessage(); }
            System.out.println(out);
        }
    }
}
