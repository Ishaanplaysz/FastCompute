package com.fastcompute.app.data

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

/** What the hub says about itself (hub_info, callable signed out). */
data class HubInfo(val hub: Int?, val latest: String?, val min: String?, val download: String?, val support: String?) {
    /** True when the hub no longer serves this app version. */
    fun outOfSupport(appVersion: String): Boolean = min != null && AppVersion.isOlder(appVersion, min)

    companion object {
        fun parse(o: org.json.JSONObject): HubInfo =
            HubInfo(o.long("hub")?.toInt(), o.str("latest"), o.str("min"), o.str("download"), o.str("support"))
    }
}
