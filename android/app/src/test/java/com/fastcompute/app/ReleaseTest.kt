package com.fastcompute.app

import com.fastcompute.app.data.AppVersion
import com.fastcompute.app.data.HelpDoc
import com.fastcompute.app.data.HubInfo
import com.fastcompute.app.data.Notice
import com.fastcompute.app.data.OutOfSupportException
import com.fastcompute.app.data.TooOldToRentShareException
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
        assertEquals(msg, OutOfSupportException.from(msg, null)!!.detail)
        assertNotNull(OutOfSupportException.from("anything", "out_of_support"))
        assertNull(OutOfSupportException.from("please agree to the Terms first", null))
    }

    @Test
    fun versionsBetweenMinAndActiveMinAreViewOnly() {
        val info = HubInfo.parse(JSONObject("""{"hub":15,"latest":"0.0.2.1","min":"0.0.1.9","active_min":"0.0.2.1","download":"https://x"}"""))
        assertEquals("0.0.2.1", info.activeMin)
        // V0.0.2.0 is still served (sign-in, wallet, updates) but can't rent, share or earn from ads.
        assertFalse(info.outOfSupport("0.0.2.0"))
        assertTrue(info.tooOldToRentShare("0.0.2.0"))
        assertFalse(info.tooOldToRentShare("0.0.2.1"))
        assertFalse(info.tooOldToRentShare("V0.0.2.10"))
        // Older than min: the hard block, which the app shows instead.
        assertTrue(info.outOfSupport("0.0.1.8"))
        // Hubs without active_min, or active_min null (= the same as min): nothing is view only.
        assertFalse(HubInfo.parse(JSONObject("""{"hub":14,"latest":"0.0.2.0","min":"0.0.1.9"}""")).tooOldToRentShare("0.0.1.9"))
        assertFalse(HubInfo.parse(JSONObject("""{"hub":15,"latest":"0.0.2.1","min":"0.0.1.9","active_min":null}""")).tooOldToRentShare("0.0.1.9"))
        assertFalse(HubInfo(8, "0.0.1.4", "0.0.1.4", null, null).tooOldToRentShare("0.0.1.4"))
        // A refused call: the hub's hint, or its words (in case a hub drops hints). Not "out of support".
        val words = "This version of FastCompute (V0.0.2.0) can't rent or share any more. Please update to V0.0.2.1 to rent and share again."
        val adWords = "This version of FastCompute (V0.0.2.0) can't rent, share or earn credits from ads any more. Please update to V0.0.2.1 to use them again."
        assertEquals(words, TooOldToRentShareException.from(words, null)!!.message)
        assertEquals(adWords, TooOldToRentShareException.from(adWords, null)!!.message)
        assertNotNull(TooOldToRentShareException.from("anything", "too_old_to_rent_share"))
        assertNull(TooOldToRentShareException.from("not enough credits", null))
        assertNull(TooOldToRentShareException.from("You can't rent your own PC. Its share is not on the market any more.", null))
        assertNull(TooOldToRentShareException.from("This version of FastCompute (V0.0.1.3) is out of support.", "out_of_support"))
        assertNull(OutOfSupportException.from(words, "too_old_to_rent_share"))
        assertNull(OutOfSupportException.from(adWords, "too_old_to_rent_share"))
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
        assertEquals("0.0.1.5", m.androidVersion)
        assertEquals(m.androidVersion, m.hubVersion)
        assertEquals("Faster sign-in.", m.notes)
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
    fun androidUpdateUsesItsOwnVersionWithoutBypassingHubCompatibility() {
        val raw = manifest.replace("\"versionCode\":105", "\"versionName\":\"0.2.0\",\"versionCode\":20000,\"notes\":\"Phone changes.\"")
        val update = UpdateManifest.parse(raw)!!
        assertEquals("0.2.0", update.androidVersion)
        assertEquals("Phone changes.", update.notes)
        assertTrue(UpdateManifest.shouldOffer(update, installedCode = 201, hubLatest = "0.0.1.5"))
        assertFalse(UpdateManifest.shouldOffer(update, installedCode = 201, hubLatest = "0.0.1.4"))
        assertFalse(UpdateManifest.shouldOffer(update, installedCode = 20000, hubLatest = "0.0.1.6"))
    }

    @Test
    fun pcPatchOffersAMissedPhoneReleaseOnlyToOlderPhonesWhenTheHubSupportsIt() {
        val patch = JSONObject(manifest).put("version", "0.0.2.9").put("tag", "V0.0.2.9").put("notes", "PC only.")
        val a = patch.getJSONObject("android").put("version", "0.2.0").put("versionCode", 20000)
            .put("hubVersion", "0.0.2.1").put("notes", "Phone changes.").put("file", "FastCompute-V0.2.0.apk")
        val update = UpdateManifest.parse(patch.toString())!!
        assertEquals("0.2.0", update.androidVersion)
        assertEquals("Phone changes.", update.notes)
        assertTrue(Updates.downloadUrl(update).endsWith("/V0.0.2.9/FastCompute-V0.2.0.apk"))
        assertTrue(UpdateManifest.shouldOffer(update, installedCode = 201, hubLatest = "0.0.2.1"))
        assertFalse(UpdateManifest.shouldOffer(update, installedCode = 201, hubLatest = "0.0.2.0"))
        assertFalse(UpdateManifest.shouldOffer(update, installedCode = 20000, hubLatest = "0.0.2.9"))
        a.remove("notes")
        assertNull(UpdateManifest.parse(patch.toString())!!.notes)
        a.put("versionCode", 4_294_987_296L)
        assertNull(UpdateManifest.parse(patch.toString()))
        a.put("versionCode", 20000).remove("hubVersion")
        assertNull(UpdateManifest.parse(patch.toString()))
        a.put("hubVersion", "0.0.2.1").remove("version")
        assertNull(UpdateManifest.parse(patch.toString()))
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
        val scoped = """{"notices":[{"id":"pc","text":"Compatible build","from":"${BuildConfig.HUB_VERSION}","to":"${BuildConfig.HUB_VERSION}"},
            {"id":"wrong","text":"Mobile number in a PC range","from":"${BuildConfig.VERSION_NAME}","to":"${BuildConfig.VERSION_NAME}"}]}"""
        assertEquals(listOf("pc"), Notice.parseList(scoped).map { it.id })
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
