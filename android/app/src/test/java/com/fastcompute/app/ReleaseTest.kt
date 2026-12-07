package com.fastcompute.app

import com.fastcompute.app.data.AppVersion
import com.fastcompute.app.data.HelpDoc
import com.fastcompute.app.data.HubInfo
import com.fastcompute.app.data.Notice
import com.fastcompute.app.data.OutOfSupportException
import com.fastcompute.app.data.UpdateManifest
import com.fastcompute.app.data.Updates
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64

class ReleaseTest {
    @Test
    fun versionsCompareNumberByNumber() {
        assertTrue(AppVersion.isOlder("0.0.1.3", "0.0.1.4"))
        assertTrue(AppVersion.isOlder("0.0.1.9", "0.0.1.10"))
        assertTrue(AppVersion.isOlder("0.0.1", "0.0.1.1"))
        assertEquals(0, AppVersion.compare("V0.0.1.4", "0.0.1.4"))
        assertEquals(0, AppVersion.compare("0.0.1", "0.0.1.0"))
        assertTrue(AppVersion.compare("0.1.0", "0.0.9.9") > 0)
        assertEquals(104, AppVersion.code("0.0.1.4"))
        assertEquals(1_020_304, AppVersion.code("1.2.3.4"))
        assertEquals(BuildConfig.VERSION_CODE, AppVersion.code(BuildConfig.VERSION_NAME))
    }

    @Test
    fun outOfSupportComesFromTheHub() {
        val info = HubInfo.parse(JSONObject("""{"hub":8,"latest":"0.0.1.5","min":"0.0.1.5","download":"https://x","support":"Support.FastCompute@gmail.com"}"""))
        assertEquals(8, info.hub)
        assertTrue(info.outOfSupport("0.0.1.4"))
        assertFalse(info.outOfSupport("0.0.1.5"))
        assertFalse(HubInfo(8, "0.0.1.4", null, null, null).outOfSupport("0.0.1.4"))
        val msg = "This version of FastCompute (V0.0.1.3) is out of support. Please update to the newest version (V0.0.1.4) to keep using FastCompute: https://x"
        assertEquals(msg, OutOfSupportException.from(msg, null)!!.message)
        assertNotNull(OutOfSupportException.from("anything", "out_of_support"))
        assertNull(OutOfSupportException.from("please agree to the Terms first", null))
    }

    private val manifest = """{"app":"FastCompute","version":"0.0.1.5","tag":"V0.0.1.5","released":"2026-12-07","minSupported":"0.0.1.4",
        "notes":"Faster sign-in.","windows":{"file":"FastCompute-Setup-0.0.1.5.exe","size":1,"sha256":"00"},
        "android":{"file":"FastCompute-V0.0.1.5.apk","size":17000000,"sha256":"${"ab".repeat(32)}","versionCode":105}}"""

    @Test
    fun onlyCorrectlySignedUpdateInformationIsTrusted() {
        val gen = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }
        val pair = gen.generateKeyPair()
        val data = manifest.toByteArray(Charsets.UTF_8)
        val sig = Signature.getInstance("SHA256withECDSA").run {
            initSign(pair.private)
            update(data)
            Base64.getEncoder().encodeToString(sign())
        }
        val key = Updates.publicKey(Base64.getEncoder().encodeToString(pair.public.encoded))
        assertTrue(Updates.verify(data, sig, key))
        assertTrue(Updates.verify(data, "$sig\n", key)) // a line break at the end of the .sig file is fine
        assertFalse(Updates.verify(manifest.replace("105", "999").toByteArray(), sig, key)) // changed by one byte
        assertFalse(Updates.verify(data, sig, gen.generateKeyPair().public)) // another key
        assertFalse(Updates.verify(data, "not base64 !", key))
        assertFalse(Updates.verify(data, sig, Updates.publicKey())) // the real release key never signed this test
        assertEquals("EC", Updates.publicKey().algorithm)
    }

    @Test
    fun updatesAreOfferedOnlyWhenNewerAndTheHubIsReady() {
        val m = UpdateManifest.parse(manifest)!!
        assertEquals("FastCompute-V0.0.1.5.apk", m.androidFile)
        assertEquals(105, m.androidVersionCode)
        assertEquals("https://github.com/Ishaanplaysz/FastCompute/releases/download/V0.0.1.5/FastCompute-V0.0.1.5.apk", Updates.downloadUrl(m))
        assertTrue(UpdateManifest.shouldOffer(m, installedCode = 104, hubLatest = "0.0.1.5"))
        assertFalse(UpdateManifest.shouldOffer(m, installedCode = 104, hubLatest = "0.0.1.4")) // the hub is not updated yet
        assertFalse(UpdateManifest.shouldOffer(m, installedCode = 104, hubLatest = null))
        assertFalse(UpdateManifest.shouldOffer(m, installedCode = 105, hubLatest = "0.0.1.5"))
        // Only plain file names and tags may go into the download address.
        assertNull(UpdateManifest.parse(manifest.replace("FastCompute-V0.0.1.5.apk", "../evil.apk")))
        assertNull(UpdateManifest.parse(manifest.replace("\"tag\":\"V0.0.1.5\"", "\"tag\":\"V0.0.1.5/../x\"")))
        assertNull(UpdateManifest.parse(manifest.replace("ab".repeat(32), "abc")))
        assertNull(UpdateManifest.parse("{}"))
    }

    @Test
    fun noticesArePlainTextForThisVersionOnly() {
        val raw = """{"notices":[
            {"id":"a","level":"warn","text":"Sign-in is slow <b>today</b>."},
            {"id":"b","level":"info","text":"Old phones only","to":"0.0.1.3"},
            {"id":"c","level":"info","text":"New phones only","from":"0.0.1.5"},
            {"id":"d","level":"info","text":"This one","from":"0.0.1.4","to":"0.0.1.4"},
            {"level":"info","text":"no id"}]}"""
        val list = Notice.parseList(raw, "0.0.1.4")
        assertEquals(listOf("a", "d"), list.map { it.id })
        assertEquals("Sign-in is slow today.", list[0].text)
        assertTrue(list[0].warn)
        assertEquals(emptyList<Notice>(), Notice.parseList("not json", "0.0.1.4"))
    }

    @Test
    fun helpQuestionsAndAnswersAreRead() {
        val doc = HelpDoc.parse("FastCompute Help\r\nVersion 1\r\n\r\nQ: What is it?\r\nA: A way to share.\r\nIt is free.\r\n\r\nQ: Broken\r\n\r\nQ: How?\nA: Like this.\n")
        assertEquals("FastCompute Help", doc.title)
        assertEquals("1", doc.version)
        assertEquals(listOf(HelpDoc.Item("What is it?", "A way to share. It is free."), HelpDoc.Item("How?", "Like this.")), doc.items)
        // The real file in support/ (bundled as assets/help.txt).
        val real = HelpDoc.parse(File("../../support/help.txt").readText(Charsets.UTF_8))
        assertTrue(real.items.size >= 5)
        assertTrue(real.items.all { it.question.endsWith("?") && it.answer.isNotBlank() })
    }
}
