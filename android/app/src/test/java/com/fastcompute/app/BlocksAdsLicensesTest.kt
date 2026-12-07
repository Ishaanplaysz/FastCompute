package com.fastcompute.app

import com.fastcompute.app.data.AgeGroup
import com.fastcompute.app.data.BlockedException
import com.fastcompute.app.data.Library
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class BlocksAdsLicensesTest {
    @Test
    fun hubBansAreRecognizedAndKeepTheHubsWords() {
        val account = "This Google account is banned from FastCompute for running an ad farm. " +
            "If you think this is a mistake, write to Support.FastCompute@gmail.com."
        val a = BlockedException.from(account, "hub|u1")!!
        assertFalse(a.connection)
        assertEquals(account, a.message)
        assertEquals("hub|u1", a.accountKey)

        val until = "FastCompute is blocked on this internet connection until 2027-03-06 because of repeated abuse."
        assertTrue(BlockedException.from(until, null)!!.connection)
        val forever = "FastCompute is blocked on this internet connection permanently."
        assertEquals(forever, BlockedException.from(forever, null)!!.message)

        assertNull(BlockedException.from("please agree to the Terms first", "hub|u1"))
        assertNull(BlockedException.from(null, null))
    }

    @Test
    fun onlyUnder18AccountsGetChildSafeAds() {
        assertEquals(AgeGroup.MinorWithParent, AgeGroup.fromWire("minor_with_parent"))
        assertEquals(AgeGroup.Adult, AgeGroup.fromWire("adult"))
        assertNull(AgeGroup.fromWire(null))
        assertNull(AgeGroup.fromWire("something_else"))
    }

    @Test
    fun licenseNamesAreGroupedAndGoogleProgramsAreNotCalledOpenSource() {
        val list = Library.parseList(
            """[{"group":"androidx.core","artifact":"core","version":"1.17.0","name":"Core","url":null,"license":"The Apache Software License, Version 2.0","licenseUrl":"https://www.apache.org/licenses/LICENSE-2.0.txt"},
                {"group":"org.jetbrains.kotlin","artifact":"kotlin-stdlib","version":"2.2.21","name":"Kotlin Stdlib","url":null,"license":"Apache-2.0","licenseUrl":null},
                {"group":"org.checkerframework","artifact":"checker-qual","version":"3.12.0","name":"${'$'}{project.name}","url":null,"license":"The MIT License","licenseUrl":"http://opensource.org/licenses/MIT"},
                {"group":"com.google.android.gms","artifact":"play-services-ads","version":"24.7.0","name":null,"url":null,"license":"Android Software Development Kit License","licenseUrl":"https://developer.android.com/studio/terms.html"},
                {"artifact":"no-group"}]""",
        )
        assertEquals(4, list.size)
        assertEquals(listOf(Library.APACHE_2, Library.APACHE_2, "MIT License", "Android Software Development Kit License"), list.map { it.licenseName })
        assertEquals(listOf(true, true, true, false), list.map { it.openSource })
        assertEquals(listOf("Core", "Kotlin Stdlib", "checker-qual", "play-services-ads"), list.map { it.title })
    }

    @Test
    fun theLicenseFilesTheAppShipsAreThere() {
        val assets = File("src/main/assets/licenses")
        assertTrue(File(assets, "apache-2.0.txt").readText().contains("Apache License"))
        assertTrue(File(assets, "org.checkerframework_checker-qual.txt").readText().contains("MIT License"))
    }
}
