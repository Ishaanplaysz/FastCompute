package com.fastcompute.app.data

import android.content.Context

/** Who agrees to the Terms: an adult, or a parent or guardian for someone under 18 (hub: p_age_group). */
enum class AgeGroup(val wire: String) {
    Adult("adult"),
    MinorWithParent("minor_with_parent");

    companion object {
        fun fromWire(value: String?): AgeGroup? = entries.firstOrNull { it.wire == value }
    }
}

/**
 * The Terms and Privacy Notice, from legal/terms.txt (bundled as assets/terms.txt, the same file the PC uses).
 * Plain text: the first line is the title, "Version 0.1.0 ..." says the version, numbered lines ("1. ...") start
 * sections, and lines starting with "  - " are bullets.
 */
data class TermsDoc(val title: String?, val version: String?, val blocks: List<Block>) {
    sealed interface Block {
        val text: String
    }
    data class Heading(override val text: String) : Block
    data class SubHeading(override val text: String) : Block
    data class Paragraph(override val text: String) : Block
    data class Bullet(override val text: String) : Block

    companion object {
        const val ASSET = "terms.txt"
        private val VERSION = Regex("""Version\s+([0-9][^\s|]*)""")
        private val SECTION = Regex("""^\d+\.\s+\S""")

        fun load(context: Context): TermsDoc? = try {
            context.assets.open(ASSET).use { parse(String(it.readBytes(), Charsets.UTF_8)) }
        } catch (e: Exception) {
            null
        }

        fun parse(raw: String): TermsDoc {
            val lines = raw.removePrefix("\uFEFF").replace("\r\n", "\n").replace('\r', '\n').split('\n')
            val version = lines.firstNotNullOfOrNull { VERSION.find(it)?.groupValues?.get(1) }
            val title = lines.firstOrNull { it.isNotBlank() }?.trim()
            val blocks = ArrayList<Block>()
            var titleSeen = false
            for (line in lines) {
                if (line.isBlank()) continue
                val text = line.trim()
                when {
                    !titleSeen && text == title -> titleSeen = true
                    text.startsWith("- ") -> blocks += Bullet(text.removePrefix("- ").trim())
                    SECTION.containsMatchIn(text) -> blocks += Heading(text)
                    VERSION.containsMatchIn(text) -> blocks += Paragraph(text)
                    // Short lines without an end mark ("Prohibited Conduct") name a part of a section.
                    text.length <= 60 && text.last().let { it != '.' && it != ':' && it != ',' } -> blocks += SubHeading(text)
                    else -> blocks += Paragraph(text)
                }
            }
            return TermsDoc(title, version, blocks)
        }

        /** True when this person must agree (again) before using the app: the hub knows about Terms and has another version. */
        fun needsAgreement(profile: Profile?, appVersion: String?): Boolean =
            profile != null && profile.hasTermsFields && appVersion != null && profile.termsVersion != appVersion
    }
}
