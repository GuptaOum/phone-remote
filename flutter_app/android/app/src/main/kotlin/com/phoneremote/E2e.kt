package com.phoneremote

import android.content.Context
import android.content.SharedPreferences
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.nio.ByteBuffer
import java.security.KeyPair
import java.security.KeyStore
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * End-to-end encryption with paired browsers: this phone's key, the browsers
 * it trusts, the open encrypted sessions, and Private mode. See docs/E2EE.md.
 *
 * The server relays all of it and is not trusted: whatever it sends, changes,
 * replays or drops may cost us the connection, but never a secret.
 */
object E2e {
    const val SEALED_SDP = "e2e1:"
    private const val TAG = "PhoneRemote"
    private const val KEYSTORE = "AndroidKeyStore"
    private const val KEY_ALIAS = "phoneremote_e2e"
    private const val PAIR_WINDOW_MS = 180_000L
    private const val MAX_SESSIONS = 16
    private val ID = Regex("[0-9a-f]{32}")

    /** One browser tab's encrypted session. */
    class Session(val channel: E2eCrypto.Channel, val bid: String, val tab: String) {
        val sid: String get() = channel.sid
        /** The browser proved it has the key: something it sealed has opened. */
        @Volatile var confirmed = false
        /** Running downloads: id → last chunk the browser confirmed. */
        val acked = ConcurrentHashMap<String, Int>()
    }

    private class Peer(val pub: ByteArray, val name: String, val at: Long)

    enum class PairState { IDLE, WAITING, COMPARE, DONE, FAILED }

    private var prefs: SharedPreferences? = null
    private var identity: KeyPair? = null
    private val peers = LinkedHashMap<String, Peer>()
    private val sessions = LinkedHashMap<String, Session>()

    /** Refuse everything that is not end-to-end encrypted. */
    @Volatile var isPrivate = false
        private set

    @Synchronized
    fun init(ctx: Context) {
        if (prefs != null) return
        val p = ctx.applicationContext.getSharedPreferences("PhoneRemoteE2e", Context.MODE_PRIVATE)
        prefs = p
        isPrivate = p.getBoolean("private", false)
        try {
            val saved = JSONObject(p.getString("peers", null) ?: "{}")
            for (bid in saved.keys()) {
                val o = saved.getJSONObject(bid)
                peers[bid] = Peer(unb64(o.getString("pub")), o.optString("name"), o.optLong("at"))
            }
        } catch (e: Exception) {
            Log.e(TAG, "e2e: paired browsers unreadable: $e")
            peers.clear()
        }
    }

    // ── This phone's key ─────────────────────────────────────────────────────
    // Stored encrypted by a key that never leaves Android's keystore.

    private fun wrapKey(create: Boolean): SecretKey? {
        val ks = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        if (!create) return null
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).apply {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build())
        }.generateKey()
    }

    private fun identity(): KeyPair {
        identity?.let { return it }
        val p = prefs!!
        p.getString("key", null)?.let { saved ->
            readIdentity(unb64(saved))?.let { identity = it; return it }
            // Unreadable for good: whoever was paired with it must pair again.
            peers.clear()
            savePeers()
        }
        val pair = E2eCrypto.newKeyPair()
        val priv = pair.private.encoded
        val pub = pair.public.encoded
        val plain = ByteBuffer.allocate(4 + priv.size + pub.size).putInt(priv.size).put(priv).put(pub).array()
        val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, wrapKey(true)) }
        val box = c.doFinal(plain)
        p.edit().putString("key", b64(c.iv + box)).commit()
        identity = pair
        return pair
    }

    /** null only when the saved key can never be opened again; other errors may pass, so they throw. */
    private fun readIdentity(saved: ByteArray): KeyPair? {
        val key = wrapKey(false) ?: return null
        val plain = try {
            Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, saved, 0, 12))
            }.doFinal(saved, 12, saved.size - 12)
        } catch (_: AEADBadTagException) {
            return null
        }
        val b = ByteBuffer.wrap(plain)
        val priv = ByteArray(b.getInt()).also { b.get(it) }
        val pub = ByteArray(b.remaining()).also { b.get(it) }
        return E2eCrypto.parseKeyPair(priv, pub)
    }

    private fun savePeers() {
        val o = JSONObject()
        for ((bid, p) in peers) o.put(bid, JSONObject().put("pub", b64(p.pub)).put("name", p.name).put("at", p.at))
        prefs!!.edit().putString("peers", o.toString()).commit()
    }

    // ── What may pass unencrypted ────────────────────────────────────────────

    // Carry nothing private and can only stop things or set up the video path.
    private val PLAIN_ALWAYS = setOf(
        "auth_ok", "auth_error", "device_removed", "pong",
        "stream_stop", "camera_stop", "rtc_close", "rtc_ice", "screen_mode", "camera_mode",
    )
    // Start a picture that only a paired browser will be able to see.
    private val PLAIN_WATCH = setOf("stream_start", "camera_start", "camera_flip", "rtc_offer")
    private val PLAIN_OUT = setOf(
        "stream_started", "stream_stopped", "stream_error",
        "camera_streaming", "camera_stopped", "camera_error",
        "rtc_ice", "rtc_error", "private_mode",
    )

    /** May this message from the server be acted on? */
    @Synchronized
    fun acceptsPlain(type: String, sealedOffer: Boolean): Boolean {
        if (type in PLAIN_ALWAYS) return true
        if (isPrivate) {
            return type in PLAIN_WATCH && (type != "rtc_offer" || sealedOffer) && sessions.values.any { it.confirmed }
        }
        // While the code is on screen nobody may operate the phone remotely:
        // a dishonest server could otherwise press "They match" itself.
        if (pairingActive()) return type in PLAIN_WATCH || type.startsWith("pf_")
        return true
    }

    /** May this message leave the phone unencrypted? */
    fun maySendPlain(text: String): Boolean {
        if (!isPrivate) return true
        val o = try { JSONObject(text) } catch (_: Exception) { return false }
        val type = o.optString("type")
        return type in PLAIN_OUT || (type == "rtc_answer" && o.optString("sdp").startsWith(SEALED_SDP))
    }

    // ── Sessions ─────────────────────────────────────────────────────────────

    @Synchronized fun session(sid: String): Session? = sessions[sid]
    @Synchronized fun confirmedSessions(): List<Session> = sessions.values.filter { it.confirmed }
    @Synchronized fun dropSessions() = sessions.clear()

    /** Throws when the message was altered or replayed. */
    fun open(s: Session, n: Long, box: String): E2eCrypto.Opened {
        val opened = s.channel.open(n, unb64(box))
        if (!s.confirmed) synchronized(this) {
            s.confirmed = true
            // This tab's earlier sessions are over.
            sessions.values.removeAll { it !== s && it.tab == s.tab && it.bid == s.bid }
        }
        return opened
    }

    /** Seal and send as one step: messages must arrive in the order they were sealed. */
    fun seal(s: Session, json: String, bytes: ByteArray = ByteArray(0), len: Int = bytes.size, wire: (Long, String) -> Unit) {
        synchronized(s.channel) {
            val m = s.channel.seal(json.toByteArray(Charsets.UTF_8), bytes, len)
            wire(m.n, b64(m.box))
        }
    }

    // ── Handshake ────────────────────────────────────────────────────────────

    @Synchronized
    fun onHandshake(msg: JSONObject, deviceId: String, send: (String) -> Unit) {
        val tab = msg.optString("from")
        val sid = msg.optString("sid")
        val pid = msg.optString("pid")
        fun reply(step: String, fill: JSONObject.() -> Unit) {
            val o = JSONObject().put("type", "e2e_hs").put("step", step).put("to", tab)
            if (sid.isNotEmpty()) o.put("sid", sid)
            if (pid.isNotEmpty()) o.put("pid", pid)
            o.fill()
            send(o.toString())
        }
        fun refuse(reason: String) = reply("error") { put("reason", reason) }
        try {
            when (msg.optString("step")) {
                "hello" -> {
                    if (!ID.matches(sid) || sessions.containsKey(sid)) return
                    val me = identity() // first: it may find the pairings are void
                    val bid = msg.optString("bid")
                    val peer = peers[bid] ?: return refuse("unknown_browser")
                    val eph = E2eCrypto.newKeyPair()
                    val ch = E2eCrypto.Channel(deviceId, sid, me, eph, peer.pub, unb64(msg.getString("eph")))
                    while (sessions.size >= MAX_SESSIONS) {
                        val old = sessions.values.firstOrNull { !it.confirmed } ?: sessions.values.first()
                        sessions.remove(old.sid)
                    }
                    sessions[sid] = Session(ch, bid, tab)
                    reply("hello_ok") {
                        put("eph", b64(E2eCrypto.rawPublic(eph.public)))
                        put("mac", b64(ch.mac))
                    }
                }
                "pair_start" -> {
                    if (pairState() != PairState.WAITING) return refuse("not_pairing")
                    // One try each time the user opens pairing: every try is a
                    // one-in-a-million guess at the code for an attacker.
                    if (pair.pid != null) return refuse("busy")
                    if (!ID.matches(pid)) return
                    val me = identity()
                    pair.pid = pid
                    pair.commit = unb64(msg.getString("commit"))
                    pair.nonce = E2eCrypto.randomBytes(32)
                    pair.send = { step, fill -> reply(step, fill) }
                    reply("pair_key") {
                        put("id", b64(E2eCrypto.rawPublic(me.public)))
                        put("nonce", b64(pair.nonce!!))
                    }
                }
                "pair_reveal" -> {
                    if (pairState() != PairState.WAITING || pid != pair.pid) return
                    val pub = unb64(msg.getString("id"))
                    val nonce = unb64(msg.getString("nonce"))
                    E2eCrypto.parsePublic(pub)
                    if (!E2eCrypto.commitMatches(pair.commit, pid, pub, nonce)) {
                        failPairing("tampered")
                        return refuse("rejected")
                    }
                    pair.browserPub = pub
                    pair.name = msg.optString("name").filter { !it.isISOControl() }.take(40).ifBlank { "Browser" }
                    pair.code = E2eCrypto.pairCode(
                        deviceId, pid, pub, E2eCrypto.rawPublic(identity().public), nonce, pair.nonce!!)
                    pair.state = PairState.COMPARE
                    pair.deadline = SystemClock.elapsedRealtime() + PAIR_WINDOW_MS
                }
                "pair_cancel" -> if (pid == pair.pid && pairingActive()) failPairing("cancelled")
            }
        } catch (e: Exception) {
            Log.e(TAG, "e2e handshake: $e")
            if (pid.isNotEmpty() && pid == pair.pid && pairingActive()) failPairing("error")
            refuse("error")
        }
    }

    // ── Pairing ──────────────────────────────────────────────────────────────
    // Only the person holding the phone can open it, and only they can accept.

    private class Pair {
        var state = PairState.IDLE
        var deadline = 0L
        var pid: String? = null
        var commit: ByteArray? = null
        var nonce: ByteArray? = null
        var browserPub: ByteArray? = null
        var name = ""
        var code = ""
        var reason = ""
        var send: ((String, JSONObject.() -> Unit) -> Unit)? = null
    }

    private var pair = Pair()

    private fun pairState(): PairState {
        val open = pair.state == PairState.WAITING || pair.state == PairState.COMPARE
        if (open && SystemClock.elapsedRealtime() > pair.deadline) failPairing("timeout")
        return pair.state
    }

    @Synchronized
    fun pairingActive(): Boolean = pairState().let { it == PairState.WAITING || it == PairState.COMPARE }

    private fun failPairing(reason: String) {
        pair = Pair().apply { state = PairState.FAILED; this.reason = reason }
    }

    @Synchronized
    fun pairStart() {
        pairCancel()
        pair = Pair().apply {
            state = PairState.WAITING
            deadline = SystemClock.elapsedRealtime() + PAIR_WINDOW_MS
        }
    }

    @Synchronized
    fun pairCancel() {
        if (pairingActive()) pair.send?.invoke("error") { put("reason", "rejected") }
        pair = Pair()
    }

    @Synchronized
    fun pairConfirm(match: Boolean) {
        if (pairState() != PairState.COMPARE) return
        val p = pair
        if (!match) {
            p.send?.invoke("error") { put("reason", "rejected") }
            return failPairing("mismatch")
        }
        val pub = p.browserPub!!
        peers[b64(E2eCrypto.keyId(pub))] = Peer(pub, p.name, System.currentTimeMillis())
        savePeers()
        p.send?.invoke("pair_done") {}
        pair = Pair().apply { state = PairState.DONE; name = p.name }
    }

    @Synchronized
    fun remove(bid: String) {
        peers.remove(bid)
        sessions.values.removeAll { it.bid == bid }
        savePeers()
    }

    /** false when it cannot be turned on: with no paired browser nothing could reach the phone. */
    @Synchronized
    fun setPrivate(on: Boolean): Boolean {
        if (on && peers.isEmpty()) return false
        isPrivate = on
        prefs!!.edit().putBoolean("private", on).commit()
        return true
    }

    /** For the app's Encryption screen. */
    @Synchronized
    fun status(): Map<String, Any> {
        val state = pairState()
        return mapOf(
            "private" to isPrivate,
            "state" to state.name.lowercase(java.util.Locale.ROOT),
            "code" to pair.code,
            "name" to pair.name,
            "reason" to pair.reason,
            "peers" to peers.map { (bid, p) ->
                mapOf("id" to bid, "name" to p.name, "at" to p.at,
                    "connected" to sessions.values.any { it.bid == bid && it.confirmed })
            },
        )
    }

    private fun b64(b: ByteArray): String = Base64.encodeToString(b, Base64.NO_WRAP)
    private fun unb64(s: String): ByteArray = Base64.decode(s, Base64.NO_WRAP)
}
