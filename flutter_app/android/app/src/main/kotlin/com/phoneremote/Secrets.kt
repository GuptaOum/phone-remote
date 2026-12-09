package com.phoneremote

import android.util.Base64

/**
 * Sign-in tokens are stored encrypted with a key that never leaves Android's
 * keystore, so a copy of the app's files (a backup, a rooted phone, an image
 * of the storage) does not hand over the account. Values saved by older
 * versions are plain and still read; they are encrypted the next time they
 * are saved.
 */
object Secrets {
    private const val TAG = "enc:"

    fun seal(plain: String): String =
        if (plain.isEmpty()) "" else TAG + Base64.encodeToString(KeystoreBox.seal(plain.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)

    /** "" when it can never be opened again: the user has to sign in again. */
    fun open(stored: String): String {
        if (!stored.startsWith(TAG)) return stored
        val box = Base64.decode(stored.substring(TAG.length), Base64.NO_WRAP)
        return KeystoreBox.open(box)?.toString(Charsets.UTF_8) ?: ""
    }
}
