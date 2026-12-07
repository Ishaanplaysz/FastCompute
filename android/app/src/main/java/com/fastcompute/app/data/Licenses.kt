package com.fastcompute.app.data

import android.content.Context
import org.json.JSONArray

/**
 * The libraries inside this app, from assets/licenses/libraries.json (made at build time from Gradle's dependency
 * graph and each library's POM file; see generate<Variant>LicenseList in app/build.gradle.kts).
 */
data class Library(
    val group: String,
    val artifact: String,
    val version: String?,
    val name: String?,
    val url: String?,
    val license: String?,
    val licenseUrl: String?,
) {
    val coordinates: String get() = "$group:$artifact"

    /** A name people can read: the POM's name, or the artifact ("core-ktx"). */
    val title: String get() = name?.takeIf { it.isNotBlank() && !it.startsWith("\${") } ?: artifact

    /** One name per license: "Apache License 2.0", "MIT License", or the POM's own words. */
    val licenseName: String
        get() {
            val l = license.orEmpty()
            return when {
                Regex("""apache""", RegexOption.IGNORE_CASE).containsMatchIn(l) && l.contains("2") -> APACHE_2
                Regex("""\bMIT\b""").containsMatchIn(l) -> "MIT License"
                l.isBlank() -> "License not stated"
                else -> l
            }
        }

    /** Google Play services and Google Mobile Ads are not open source: they come with Google's own terms. */
    val openSource: Boolean get() = !(license.orEmpty().contains("Android Software Development Kit License") || licenseName == "License not stated")

    companion object {
        const val APACHE_2 = "Apache License 2.0"
        const val LIST_ASSET = "licenses/libraries.json"
        const val APACHE_TEXT_ASSET = "licenses/apache-2.0.txt"

        fun parseList(raw: String): List<Library> {
            val a = JSONArray(raw)
            return (0 until a.length()).mapNotNull { i ->
                val o = a.optJSONObject(i) ?: return@mapNotNull null
                val group = o.str("group") ?: return@mapNotNull null
                val artifact = o.str("artifact") ?: return@mapNotNull null
                Library(group, artifact, o.str("version"), o.str("name"), o.str("url"), o.str("license"), o.str("licenseUrl"))
            }
        }

        fun load(context: Context): List<Library>? = try {
            context.assets.open(LIST_ASSET).use { parseList(String(it.readBytes(), Charsets.UTF_8)) }
        } catch (e: Exception) {
            null
        }

        /** The full license text that ships with the app: the library's own file, or the one Apache 2.0 text. */
        fun licenseText(context: Context, lib: Library): String? {
            fun read(path: String) = try {
                context.assets.open(path).use { String(it.readBytes(), Charsets.UTF_8) }
            } catch (e: Exception) {
                null
            }
            return read("licenses/${lib.group}_${lib.artifact}.txt") ?: if (lib.licenseName == APACHE_2) read(APACHE_TEXT_ASSET) else null
        }
    }
}
