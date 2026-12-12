package com.fastcompute.app.data

import android.annotation.SuppressLint
import android.content.Context
import android.provider.Settings
import java.security.MessageDigest
import java.util.UUID

/**
 * This phone's scrambled code for the hub (hub v14): the free 200 credits come once per PC or phone, and accounts on
 * the same phone can't rent from each other. Only a SHA-256 hash leaves the phone, never the phone's own ID.
 * ANDROID_ID stays the same for this app on this phone (also after reinstalling); if a phone has none, a random
 * code is kept in the app's settings instead.
 */
object DeviceCode {
    private const val PREFIX = "fastcompute-pc-v1:"

    @Volatile private var cached: String? = null

    @SuppressLint("HardwareIds")
    fun get(context: Context): String = cached ?: synchronized(this) {
        cached ?: run {
            val id = try {
                Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
            } catch (e: Exception) {
                null
            }
            val raw = id?.trim()?.takeIf { it.isNotEmpty() && it != "9774d56d682e549c" } // (a known shared ID on old phones)
                ?.let { "android:$it" }
                ?: fallback(context)
            hash(raw).also { cached = it }
        }
    }

    /** The code the hub gets for [raw] (64 hex characters), like the PC app's engine/machine.js pcCode. */
    fun hash(raw: String): String =
        MessageDigest.getInstance("SHA-256").digest((PREFIX + raw).toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    private fun fallback(context: Context): String {
        val prefs = context.getSharedPreferences("device", Context.MODE_PRIVATE)
        val kept = prefs.getString("pc_id", null)
        if (kept != null) return "random:$kept"
        val made = UUID.randomUUID().toString()
        prefs.edit().putString("pc_id", made).apply()
        return "random:$made"
    }
}
