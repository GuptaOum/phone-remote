package com.phoneremote

import android.content.Context
import android.util.Base64
import java.io.File
import java.util.concurrent.Executors

/**
 * The key to the account's encrypted server storage, once the user has typed
 * the storage password on this phone. See docs/E2EE.md.
 */
object Vault {
    /** Unlocking and file work take seconds: never on the main thread. */
    val worker: java.util.concurrent.ExecutorService = Executors.newSingleThreadExecutor()

    private var crypto: VaultCrypto? = null

    private fun prefs(ctx: Context) = ctx.applicationContext.getSharedPreferences("PhoneRemoteVault", Context.MODE_PRIVATE)

    /** Which vault this phone can open, or null. */
    fun id(ctx: Context): String? = if (open(ctx) == null) null else prefs(ctx).getString("id", null)

    @Synchronized
    private fun open(ctx: Context): VaultCrypto? {
        crypto?.let { return it }
        val saved = prefs(ctx).getString("key", null) ?: return null
        val master = KeystoreBox.open(Base64.decode(saved, Base64.NO_WRAP))
        if (master == null) {
            lock(ctx)
            return null
        }
        return VaultCrypto(master).also { crypto = it }
    }

    private fun need(ctx: Context) = open(ctx) ?: throw IllegalStateException("Enter your storage password first")

    /** Throws when the password is wrong. */
    fun unlock(ctx: Context, id: String, password: String, salt: String, iterations: Int, key: String) {
        val master = VaultCrypto.unlock(id, password, Base64.decode(salt, Base64.NO_WRAP), iterations, Base64.decode(key, Base64.NO_WRAP))
        val box = Base64.encodeToString(KeystoreBox.seal(master), Base64.NO_WRAP)
        synchronized(this) {
            prefs(ctx).edit().putString("id", id).putString("key", box).commit()
            crypto = VaultCrypto(master)
        }
    }

    @Synchronized
    fun lock(ctx: Context) {
        crypto = null
        prefs(ctx).edit().clear().commit()
    }

    /** The real names; null for one this key does not open. */
    fun names(ctx: Context, locked: List<String>): List<String?> {
        val v = open(ctx)
        return locked.map { try { v?.openName(it) } catch (_: Exception) { null } }
    }

    fun lockName(ctx: Context, name: String): String = need(ctx).lockName(name)

    fun lockFile(ctx: Context, src: String, dst: String, locked: String) = work(dst) { tmp ->
        File(src).inputStream().buffered().use { i -> tmp.outputStream().buffered().use { o -> need(ctx).lockFile(i, o, locked) } }
    }

    fun openFile(ctx: Context, src: String, dst: String, locked: String) = work(dst) { tmp ->
        File(src).inputStream().buffered().use { i -> tmp.outputStream().buffered().use { o -> need(ctx).openFile(i, o, locked) } }
    }

    /** Only a file that checked out to its last byte gets its real name. */
    private fun work(dst: String, fill: (File) -> Unit) {
        val tmp = File("$dst.part")
        try {
            fill(tmp)
            val out = File(dst)
            if (!tmp.renameTo(out)) tmp.copyTo(out, overwrite = true)
        } finally {
            tmp.delete()
        }
    }
}
