package com.fastcompute.app

import com.fastcompute.app.data.Profile
import com.fastcompute.app.data.TermsDoc
import com.fastcompute.app.data.TermsDoc.Bullet
import com.fastcompute.app.data.TermsDoc.Heading
import com.fastcompute.app.data.TermsDoc.Paragraph
import com.fastcompute.app.data.TermsDoc.SubHeading
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class TermsTest {
    @Test
    fun theBundledTermsFileParses() {
        // The same file the app bundles (assets.srcDirs "../../legal") and the PC shows.
        val doc = TermsDoc.parse(File("../../legal/terms.txt").readText(Charsets.UTF_8))
        assertTrue(doc.version.orEmpty(), Regex("""^[0-9][^\s|]*$""").matches(doc.version.orEmpty()))
        // Someone who agreed to these Terms on the PC is not asked again; everyone on older Terms is.
        fun agreedTo(version: String) = Profile.parse(JSONObject("""{"id":"u1","terms_version":"$version","terms_accepted_at":"2026-12-28T16:45:06+00:00"}"""))
        assertFalse(TermsDoc.needsAgreement(agreedTo(doc.version!!), doc.version))
        assertTrue(TermsDoc.needsAgreement(agreedTo("0.1.6"), doc.version))
        assertTrue(doc.title.orEmpty().startsWith("FastCompute"))
        assertTrue(doc.blocks.any { it is Heading && it.text.startsWith("1. ") })
        assertTrue(doc.blocks.count { it is Bullet } >= 5)
        assertTrue(doc.blocks.none { it.text.contains('\r') || it.text.startsWith("- ") })
    }

    @Test
    fun versionTitleBulletsAndHeadings() {
        val doc = TermsDoc.parse("\uFEFFTitle\r\nVersion 2.3-beta | Effective soon\r\n\r\n1. Start\r\n  - Hosts: share\r\nSome text.\r\nSmall heading\r\n")
        assertEquals("2.3-beta", doc.version)
        assertEquals("Title", doc.title)
        assertEquals(
            listOf(Paragraph("Version 2.3-beta | Effective soon"), Heading("1. Start"), Bullet("Hosts: share"), Paragraph("Some text."), SubHeading("Small heading")),
            doc.blocks,
        )
        assertNull(TermsDoc.parse("No version here").version)
    }

    @Test
    fun onlyHubsWithTermsAskAndOnlyForAnotherVersion() {
        fun profile(json: String) = Profile.parse(JSONObject(json))
        val oldHub = profile("""{"id":"u1","name":"A"}""")
        assertFalse(oldHub.hasTermsFields)
        assertFalse(TermsDoc.needsAgreement(oldHub, "0.1.0"))
        val notYet = profile("""{"id":"u1","terms_version":null,"terms_accepted_at":null,"age_group":null}""")
        assertTrue(TermsDoc.needsAgreement(notYet, "0.1.0"))
        val agreed = profile("""{"id":"u1","terms_version":"0.1.0","terms_accepted_at":"2026-12-06T11:00:00+00:00","age_group":"minor_with_parent"}""")
        assertFalse(TermsDoc.needsAgreement(agreed, "0.1.0"))
        assertTrue(TermsDoc.needsAgreement(agreed, "0.2.0"))
        assertEquals("minor_with_parent", agreed.ageGroup)
        assertTrue(agreed.termsAcceptedAt != null)
        assertFalse(TermsDoc.needsAgreement(null, "0.1.0"))
        assertFalse(TermsDoc.needsAgreement(notYet, null))
    }
}
