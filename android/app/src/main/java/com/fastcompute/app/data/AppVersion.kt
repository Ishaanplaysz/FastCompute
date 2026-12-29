package com.fastcompute.app.data

import com.fastcompute.app.BuildConfig

/** App versions like "0.0.1.4" (a leading "V" is allowed). */
object AppVersion {
    /** Compares part by part: "0.0.1.10" is newer than "0.0.1.9"; missing parts count as 0. */
    fun compare(a: String?, b: String?): Int {
        val x = parts(a)
        val y = parts(b)
        for (i in 0 until maxOf(x.size, y.size)) {
            val d = x.getOrElse(i) { 0 }.compareTo(y.getOrElse(i) { 0 })
            if (d != 0) return d
        }
        return 0
    }

    fun isOlder(a: String?, b: String?): Boolean = compare(a, b) < 0

    /** a.b.c.d -> a*1000000 + b*10000 + c*100 + d (the Android versionCode rule). */
    fun code(v: String?): Int {
        val p = parts(v)
        return p.getOrElse(0) { 0 } * 1_000_000 + p.getOrElse(1) { 0 } * 10_000 + p.getOrElse(2) { 0 } * 100 + p.getOrElse(3) { 0 }
    }

    private fun parts(v: String?): List<Int> =
        v.orEmpty().trim().removePrefix("V").removePrefix("v").split('.').map { s -> s.trim().takeWhile { it.isDigit() }.toIntOrNull() ?: 0 }
}

/**
 * What the hub says about itself (hub_info, callable signed out). [activeMin] (hub v15, "active_min"): the oldest app
 * version that may still rent and share; null means the same as [min]. [discordInvite]: the invite link of our Discord
 * server, when the owner set one.
 */
data class HubInfo(
    val hub: Int?,
    val latest: String?,
    val min: String?,
    val download: String?,
    val support: String?,
    val activeMin: String? = null,
    val discordInvite: String? = null,
) {
    /** Both hub minimums use the PC compatibility version, not the phone's versionName. */
    fun outOfSupport(hubVersion: String = BuildConfig.HUB_VERSION): Boolean = min != null && AppVersion.isOlder(hubVersion, min)

    /**
     * True when this app version can't rent or share any more (older than [activeMin]). It is "view only": sign-in,
     * wallet, history, free credits and updates still work. When [outOfSupport] is also true, that screen wins.
     */
    fun tooOldToRentShare(hubVersion: String = BuildConfig.HUB_VERSION): Boolean = activeMin != null && AppVersion.isOlder(hubVersion, activeMin)

    companion object {
        private const val DISCORD = "https://discord.gg/ApKMYvJSjB"
        private val discordLink = Regex("https://(discord\\.gg|discord\\.com/invite)/[A-Za-z0-9-]+")

        /** Only a real Discord invite may replace the built-in one. */
        fun discordInvite(info: HubInfo?): String = info?.discordInvite?.trim()?.takeIf { discordLink.matches(it) } ?: DISCORD

        fun parse(o: org.json.JSONObject): HubInfo = HubInfo(
            o.long("hub")?.toInt(), o.str("latest"), o.str("min"), o.str("download"), o.str("support"), o.str("active_min"), o.str("discord_invite"),
        )
    }
}
