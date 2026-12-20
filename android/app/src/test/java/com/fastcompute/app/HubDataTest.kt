package com.fastcompute.app

import com.fastcompute.app.data.Describe
import com.fastcompute.app.data.DeviceCode
import com.fastcompute.app.data.Format
import com.fastcompute.app.data.Kinds
import com.fastcompute.app.data.LedgerEntry
import com.fastcompute.app.data.MarketActivity
import com.fastcompute.app.data.Offer
import com.fastcompute.app.data.Overview
import com.fastcompute.app.data.Pay
import com.fastcompute.app.data.Profile
import com.fastcompute.app.data.PublicName
import com.fastcompute.app.data.RentalInfo
import com.fastcompute.app.data.States
import com.fastcompute.app.data.Times
import com.fastcompute.app.data.TrustEvent
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset
import java.util.Locale

class HubDataTest {
    private val us = Locale.US

    @Test
    fun creditsShowUpToTwoDecimalsAndNeverRoundUp() {
        assertEquals("250", Format.credits(250_000_000, us))
        assertEquals("1.5", Format.credits(1_500_000, us))
        assertEquals("0.99", Format.credits(999_999, us))
        assertEquals("1,234.56", Format.credits(1_234_567_890, us))
        assertEquals("< 0.01", Format.price(4_000, us))
        assertEquals("2.4", Format.price(2_400_000, us))
        assertEquals("50%", Format.percent(0.5, us))
    }

    @Test
    fun creditChangesShowTheirSign() {
        assertEquals("+200", Format.signedCredits(200_000_000, us))
        assertEquals("-3.2", Format.signedCredits(-3_200_000, us))
        assertEquals("+0.5", Format.signedCredits(500_000, us))
        assertEquals("< 0.01", Format.signedCredits(-1_000, us))
        assertEquals("+0", Format.signedCredits(0, us))
    }

    @Test
    fun countdownRoundsUpToWholeSeconds() {
        assertEquals("5:00", Format.countdown(300_000))
        assertEquals("4:59", Format.countdown(299_000))
        assertEquals("0:01", Format.countdown(1))
        assertEquals("0:00", Format.countdown(0))
        assertEquals("1:02:03", Format.countdown(3_723_000))
    }

    @Test
    fun hubTimesParse() {
        assertEquals(1_796_441_709_249L, Times.parse("2026-12-05T03:35:09.249123+00:00"))
        assertEquals(1_796_441_709_000L, Times.parse("2026-12-05 03:35:09+00"))
        assertEquals(1_796_441_709_000L, Times.parse("2026-12-05T09:05:09+05:30"))
        assertNull(Times.parse("soon"))
        assertNull(Times.parse(null))
    }

    @Test
    fun daysAndTimesReadNaturally() {
        val now = Times.parse("2026-12-05T15:00:00+00:00")!!
        // Newer Java versions put a narrow space before AM/PM.
        fun day(at: String) = Format.dayAndTime(Times.parse(at)!!, now, ZoneOffset.UTC, us).replace('\u202F', ' ')
        assertEquals("Today, 2:05 PM", day("2026-12-05T14:05:00+00:00"))
        assertEquals("Yesterday, 9:12 AM", day("2026-12-04T09:12:00+00:00"))
        assertEquals("Dec 3, 2:05 PM", day("2026-12-03T14:05:00+00:00"))
    }

    @Test
    fun durationsAreShortAndPlain() {
        assertEquals("0 min", Describe.duration(null))
        assertEquals("25 min", Describe.duration(25))
        assertEquals("2 h", Describe.duration(120))
        assertEquals("2 h 10 min", Describe.duration(130))
        assertEquals("1 day 1 h", Describe.duration(1500))
        assertEquals("3 days", Describe.duration(3 * 24 * 60))
    }

    private fun offer(json: String, kind: String = Kinds.MINIPC) = Offer.parse(JSONObject(json), kind)

    @Test
    fun v4OffersSayWhatTheyAreAndWhatTheyCost() {
        val pc = offer(
            """{"offer_id":"o1","kind":"minipc","share_as":"pc","host":"A7F3","online":true,
            "available":{"cores":8,"ram_gb":32,"disk_gb":120},
            "prices":{"cpu_core_h":1000000,"ram_gb_h":500000,"disk_gb_day":200000,"net_gb":500000},
            "est_per_hour":2400000,"trust":7,"trust_all":12,"something_new":{"x":1}}""",
        )!!
        assertEquals("CPU + RAM: 8 cores, 32 GB", Describe.whatItIs(pc))
        assertEquals("from 2.4 credits per hour", Describe.price(pc))
        assertEquals(7L, pc.trust)
        assertEquals("A7F3", pc.host)

        val ram = offer("""{"offer_id":"o2","kind":"minipc","share_as":"ram","available":{"ram_gb":16},"prices":{"ram_gb_h":250000}}""")!!
        assertEquals("Memory: 16 GB", Describe.whatItIs(ram))
        val cpu = offer("""{"offer_id":"o3","kind":"minipc","share_as":"cpu","available":{"cores":4},"prices":{"cpu_core_h":500000}}""")!!
        assertEquals("CPU cores: 4 cores", Describe.whatItIs(cpu))
        val gpu = offer(
            """{"offer_id":"o4","kind":"gpu","share_as":"gpu","gpu_name":"NVIDIA GeForce RTX 4090","available":{"slots":1},"prices":{"gpu_min":20000}}""",
            Kinds.GPU,
        )!!
        assertEquals("GPU: RTX 4090", Describe.whatItIs(gpu))
        assertEquals("1.2 credits per hour", Describe.price(gpu))
        // A daily price is billed differently on hubs before v10.
        val disk = offer("""{"offer_id":"o5","kind":"storage","available":{"gb":500},"prices":{"gb_day":200000}}""", Kinds.STORAGE)!!
        assertEquals("Storage: 500 GB", Describe.whatItIs(disk))
        assertEquals("0.2 credits per GB per day", Describe.price(disk, 9))
        assertEquals("2 credits per GB per copy (paid once)", Describe.price(disk, 10))
    }

    @Test
    fun storageUsesTheConnectedHubsBillingPeriod() {
        val v10 = offer("""{"offer_id":"s1","kind":"storage","available":{"gb":100},"prices":{"gb":2500000,"gb_day":250000},"est_per_hour":99}""", Kinds.STORAGE)!!
        assertEquals("2.5 credits per GB per copy (paid once)", Describe.price(v10, 14))
        assertEquals("2.5 credits per GB per copy now and every 30 days", Describe.price(v10, 15))
        assertEquals(Describe.price(v10, 15), Describe.price(v10, 16))
        assertEquals("Check the storage price and renewal terms on your PC", Describe.price(v10))
        val noPrice = offer("""{"offer_id":"s2","kind":"storage","available":{"gb":100},"prices":{},"est_per_hour":99}""", Kinds.STORAGE)!!
        assertNull(Describe.price(noPrice, 15))
    }

    @Test
    fun usernamesReplaceIdsOnlyWhenSet() {
        assertEquals("Host #30BB", Format.host("30BB"))
        assertEquals("Host #30BB", Format.host("30BB", null))
        assertEquals("Host #30BB", Format.host("30BB", "  "))
        assertEquals("CoolCat_7", Format.host("30BB", "CoolCat_7"))
        assertEquals("Renter #9C2B", Format.renter("9C2B", ""))
        assertEquals("Max_99", Format.renter("9C2B", "Max_99"))
        // From the hub (v10): host_name / renter_name next to the IDs; older hubs send neither.
        val row = MarketActivity.parse(
            JSONObject(
                """{"history":[{"kind":"minipc","host":"30BB","host_name":null,"renter":"9C2B","renter_name":"Max_99","state":"ended","minutes":120}]}""",
            ),
        ).history.single()
        assertEquals("30BB", row.host)
        assertNull(row.hostName)
        assertEquals("Max_99", row.renterName)
        val named = offer("""{"offer_id":"o9","kind":"minipc","host":"A7F3","host_name":"CoolCat_7","prices":{"cpu_core_h":1}}""")!!
        assertEquals("CoolCat_7", Format.host(named.host, named.hostName))
        val profile = Profile.parse(JSONObject("""{"id":"u1","public_name":null}"""))
        assertTrue(profile.hasPublicName)
        assertNull(profile.publicName)
        assertFalse(Profile.parse(JSONObject("""{"id":"u1"}""")).hasPublicName)
        assertEquals("CoolCat_7", Profile.parse(JSONObject("""{"id":"u1","public_name":"CoolCat_7"}""")).publicName)
    }

    @Test
    fun usernamesAreCheckedBeforeSending() {
        assertNull(PublicName.problem("Cool_Cat7"))
        assertNull(PublicName.problem("abc"))
        assertEquals("Use at least 3 letters or numbers.", PublicName.problem("ab"))
        assertEquals("Use 20 letters or numbers at most.", PublicName.problem("a".repeat(21)))
        assertEquals("Use only letters, numbers or _ (no spaces).", PublicName.problem("Cool Cat"))
        assertEquals("Use only letters, numbers or _ (no spaces).", PublicName.problem("cat#1"))
    }

    @Test
    fun everyoneRowsAreOnePlainSentence() {
        fun row(json: String) = MarketActivity.parse(JSONObject("""{"history":[$json]}""")).history.single()
        val pc = row("""{"kind":"minipc","host":"30BB","renter":"9C2B","state":"ended","minutes":130,"end_reason":"renter_stopped"}""")
        assertEquals("Renter #9C2B rented a PC from Host #30BB for about 2 hours.", Describe.everyoneSentence(pc))
        assertEquals("You rented a PC from Host #30BB for about 2 hours.", Describe.everyoneSentence(pc, Describe.Role.RENTER))
        assertEquals("Renter #9C2B rented a PC from you for about 2 hours.", Describe.everyoneSentence(pc, Describe.Role.HOST))
        val named = row("""{"kind":"gpu","host":"30BB","host_name":"CoolCat_7","renter":"9C2B","state":"ended","minutes":25}""")
        assertEquals("Renter #9C2B rented a graphics card from CoolCat_7 for 25 minutes.", Describe.everyoneSentence(named))
        val storage = row("""{"kind":"storage","host":"A7F3","renter":"41AA","state":"out_of_credit","spec":{"gb":50},"minutes":300,"end_reason":"out_of_credit"}""")
        assertEquals("Renter #41AA rented 50 GB of storage from Host #A7F3 for 5 hours.", Describe.everyoneSentence(storage))
        val memory = row("""{"kind":"minipc","purpose":"ram","host":"A7F3","renter":"41AA","state":"ended","spec":{"ram_gb":8},"minutes":45}""")
        assertEquals("Renter #41AA rented 8 GB of memory from Host #A7F3 for 45 minutes.", Describe.everyoneSentence(memory))
        val no = row("""{"kind":"minipc","host":"30BB","renter":"9C2B","state":"denied","end_reason":"host_denied","minutes":0}""")
        assertEquals("Renter #9C2B asked Host #30BB for a PC, but the host said no.", Describe.everyoneSentence(no))
        assertEquals("Renter #9C2B asked you for a PC, but you said no.", Describe.everyoneSentence(no, Describe.Role.HOST))
        val late = row("""{"kind":"minipc","host":"30BB","renter":"9C2B","state":"denied","end_reason":"request_expired"}""")
        assertEquals("Renter #9C2B asked Host #30BB for a PC, but got no answer.", Describe.everyoneSentence(late))
        assertEquals("for less than a minute", Describe.forHowLong(0))
        assertEquals("for 1 minute", Describe.forHowLong(1))
        assertEquals("for 90 minutes", Describe.forHowLong(90))
        assertEquals("for 3 hours", Describe.forHowLong(180))
        assertEquals("for about 2 days", Describe.forHowLong(50 * 60))
    }

    @Test
    fun everyoneRowsAreGroupedTodayYesterdayEarlier() {
        val now = Times.parse("2026-12-05T15:00:00+00:00")!!
        fun row(endedAt: String) = MarketActivity.parse(
            JSONObject("""{"history":[{"kind":"gpu","host":"30BB","renter":"9C2B","state":"ended","ended_at":"$endedAt"}]}"""),
        ).history.single()
        val rows = listOf(row("2026-12-05T14:05:00+00:00"), row("2026-12-05T01:00:00+00:00"), row("2026-12-04T09:12:00+00:00"), row("2026-12-01T10:00:00+00:00"))
        val groups = Describe.byDay(rows, now, ZoneOffset.UTC)
        assertEquals(listOf(Describe.Day.TODAY, Describe.Day.YESTERDAY, Describe.Day.EARLIER), groups.map { it.first })
        assertEquals(listOf(2, 1, 1), groups.map { it.second.size })
        assertEquals("2:05 PM", Describe.everyoneTime(rows[0].endedAt!!, now, ZoneOffset.UTC, us).replace('\u202F', ' '))
        assertEquals("Dec 1", Describe.everyoneTime(rows[3].endedAt!!, now, ZoneOffset.UTC, us))
    }

    @Test
    fun v3CashOnlyOffersAreSkippedAndBothKeepsThePlatformPrice() {
        val rows = JSONArray(
            """[
            {"offer_id":"cash1","kind":"gpu","accepts":"cash","prices":null,"cash_prices":{"gpu_min":20000},"est_per_hour":null,"est_cash_per_hour":1200000},
            {"offer_id":"both","kind":"gpu","accepts":"both","prices":{"gpu_min":30000},"cash_prices":{"gpu_min":10000},"est_per_hour":1800000,"est_cash_per_hour":600000},
            {"offer_id":"old","kind":"gpu","currency":"cash","prices":{"gpu_min":10000}},
            {"offer_id":"noprice","kind":"gpu"},
            {"kind":"gpu","prices":{"gpu_min":1}}
            ]""",
        )
        val list = Offer.parseList(rows, Kinds.GPU)
        assertEquals(listOf("both"), list.map { it.offerId })
        assertEquals("1.8 credits per hour", Describe.price(list.single()))
        assertTrue(Offer.parseList(null, Kinds.GPU).isEmpty())
        assertTrue(Offer.parseList(JSONObject("{}"), Kinds.GPU).isEmpty())
    }

    @Test
    fun ledgerKeepsCreditsAndBonusHoursButSkipsCashCredits() {
        val rows = JSONArray(
            """[
            {"delta_micro":-100000000,"reason":"test_buy","currency":"cash","at":"2026-12-05T10:00:00+00:00"},
            {"delta_micro":-250,"reason":"rent","rental_id":"r7","currency":"cash_hours","at":"2026-12-05T10:00:00+00:00"},
            {"delta_micro":50000000,"reason":"ad_reward","currency":"platform","at":"2026-12-05T09:00:00+00:00"},
            {"delta_micro":200000000,"reason":"signup_bonus","at":"2026-12-05T08:00:00+00:00"},
            {"delta_micro":5,"reason":"bonus","currency":"something_new","at":"2026-12-05T08:00:00+00:00"},
            {"reason":"broken"}
            ]""",
        )
        val list = LedgerEntry.parseList(rows)
        assertEquals(listOf("rent", "ad_reward", "signup_bonus"), list.map { it.reason })
        assertTrue(list[0].isHours)
        assertEquals("-0.25 Bonus hours", Format.signedHours(list[0].deltaMicro, us))
        assertEquals("Rented with Bonus hours", Describe.ledgerTitle(list[0], null))
        assertEquals("Rented a computer", Describe.ledgerTitle(list[0], RentalInfo(Kinds.MINIPC, "minipc")))
        assertEquals("Watched an ad", Describe.ledgerTitle(list[1], null))
        assertEquals("Welcome gift", Describe.ledgerTitle(list[2], null))
        assertEquals(false, list[2].isHours)
    }

    @Test
    fun hubV14CreditsOnHoldTakenBackAndTheGift() {
        // A new account's earnings wait 24 hours: their own line (not mixed with what already counts), the latest time.
        val rows = JSONArray(
            """[
            {"delta_micro":300000,"reason":"earn","rental_id":"r1","at":"2026-12-11T10:02:00+00:00","hold_state":"held","hold_until":"2026-12-12T10:02:00+00:00"},
            {"delta_micro":200000,"reason":"earn","rental_id":"r1","at":"2026-12-11T10:01:00+00:00","hold_state":"held","hold_until":"2026-12-12T10:01:00+00:00"},
            {"delta_micro":100000,"reason":"earn","rental_id":"r1","at":"2026-12-10T09:00:00+00:00","hold_state":"released","hold_until":"2026-12-11T09:00:00+00:00"},
            {"delta_micro":-4000000,"reason":"taken_back","at":"2026-12-11T11:00:00+00:00","hold_state":null}
            ]""",
        )
        val grouped = LedgerEntry.group(LedgerEntry.parseList(rows))
        assertEquals(listOf("taken_back", "earn", "earn"), grouped.map { it.reason })
        assertEquals("Taken back (cheating)", Describe.ledgerTitle(grouped[0], null))
        assertNull(grouped[0].hold)
        val held = grouped[1]
        assertEquals(LedgerEntry.HELD, held.hold)
        assertEquals(500_000L, held.deltaMicro)
        assertEquals(Times.parse("2026-12-12T10:02:00+00:00"), held.holdUntil)
        assertEquals("released", grouped[2].hold)

        val p = Profile.parse(
            JSONObject(
                """{"id":"u1","held_micro":500000,"held_next_at":"2026-12-12T10:01:00+00:00","held_until":"2026-12-12T10:02:00+00:00",
                    "gift":{"given":false,"at":null,"note":"pc_used"},"new_account":true,"cheat_warned_at":"2026-12-11T11:00:00+00:00"}""",
            ),
        )
        assertEquals(500_000L, p.heldMicro)
        assertEquals(Times.parse("2026-12-12T10:02:00+00:00"), p.heldUntil)
        assertEquals(false, p.giftGiven)
        assertEquals(Profile.GIFT_PC_USED, p.giftNote)
        assertEquals(Times.parse("2026-12-11T11:00:00+00:00"), p.cheatWarnedAt)
        // Hubs before v14 send none of it.
        val old = Profile.parse(JSONObject("""{"id":"u1"}"""))
        assertNull(old.heldMicro)
        assertNull(old.giftGiven)
        assertNull(old.cheatWarnedAt)
    }

    @Test
    fun thePhoneCodeIsTheSameScrambledFormAsThePcs() {
        // SHA-256 of "fastcompute-pc-v1:" + the ID, like engine/machine.js (worked out with Node).
        assertEquals("78b8efc403ba1d9fa262d7fae52f64ff2196a4e7e8da86c8b40dc8c4775f056c", DeviceCode.hash("android:3f2a9c1b7d4e5f60"))
        assertNotEquals(DeviceCode.hash("android:3f2a9c1b7d4e5f60"), DeviceCode.hash("android:3f2a9c1b7d4e5f61"))
    }

    @Test
    fun bonusHoursReadSimply() {
        assertEquals("2.5", Format.hours(2.5, us))
        assertEquals("1.12", Format.hours(1.125, us))
        assertEquals("2.5 Bonus hours", Format.bonusHours(2.5, us))
        assertEquals("1 Bonus hour", Format.bonusHours(1.0, us))
        assertEquals("0 Bonus hours", Format.bonusHours(0.0, us))
        assertEquals("+1 Bonus hour", Format.signedHours(1000, us))
        assertEquals("-0.42 Bonus hours", Format.signedHours(-417, us))
        assertEquals("< 0.01 Bonus hours", Format.signedHours(-2, us))
        assertEquals("8 min left", Format.minutesLeft(8 * 60_000 + 59_000))
        assertEquals("less than 1 min left", Format.minutesLeft(30_000))
        assertEquals("time is up", Format.minutesLeft(0))
        // My rentals paid with Bonus hours say so instead of an amount of credits.
        assertEquals("Paid with Bonus hours · 0.42 hours used", Describe.payLine("cash_hours", "ended", Describe.Role.RENTER, 0.417))
        assertEquals("Paid with Bonus hours · 1 hour used", Describe.payLine("cash_hours", "active", Describe.Role.RENTER, 1.0))
        assertEquals("Paid with Bonus hours", Describe.payLine("cash_hours", "active", Describe.Role.RENTER, null))
        assertEquals("Paid with Bonus hours · you get Trust Score", Describe.payLine("cash_hours", "ended", Describe.Role.HOST, null))
        assertEquals("Pays with Bonus hours", Describe.payLine("cash_hours", "requested", Describe.Role.RENTER, null))
        assertNull(Describe.payLine("cash_hours", "denied", Describe.Role.RENTER, null))
        assertNull(Describe.payLine("platform", "ended", Describe.Role.RENTER, null))
        assertNull(Describe.payLine("cash_hours", "ended", Describe.Role.OTHER, null))
    }

    @Test
    fun backupBonusHostNoticesAndTrustChangesUsePlainWords() {
        val bonus = LedgerEntry.parseList(
            JSONArray(
                """[{"delta_micro":250,"reason":"backup_bonus","rental_id":"r1","currency":"cash_hours","at":"2026-12-05T10:00:00+00:00"},
                    {"delta_micro":250,"reason":"backup_bonus","rental_id":"r1","currency":"cash_hours","at":"2026-12-05T09:00:00+00:00"}]""",
            ),
        )
        val grouped = LedgerEntry.group(bonus)
        assertEquals(1, grouped.size)
        assertEquals("Backup bonus", Describe.ledgerTitle(grouped[0], RentalInfo(Kinds.MINIPC, "minipc")))
        assertEquals("+0.5 Bonus hours", Format.signedHours(grouped[0].deltaMicro, us))
        assertEquals("+0.25 Bonus hours", Format.signedHours(bonus[0].deltaMicro, us))

        // The host gave notice (quit_at): local 24-hour time.
        val at = Times.parse("2026-12-05T09:00:00+00:00")!!
        val ist = java.time.ZoneId.of("Asia/Kolkata")
        assertEquals("14:30", Format.clock(at, ist))
        assertEquals(
            "Host #A7F3 is leaving at 14:30. Your PC will move to another host by itself.",
            Describe.quitNotice("A7F3", at, Describe.Role.RENTER, zone = ist),
        )
        assertEquals("You are leaving at 14:30. Their PC will move to another host by itself.", Describe.quitNotice("A7F3", at, Describe.Role.HOST, zone = ist))
        // A GPU, storage or a part does not move by itself: it stops when the host leaves.
        assertEquals("Host #A7F3 is leaving at 14:30. Save your work before then.", Describe.quitNotice("A7F3", at, Describe.Role.RENTER, moves = false, zone = ist))
        assertEquals("You are leaving at 14:30. The renter was told.", Describe.quitNotice("A7F3", at, Describe.Role.HOST, moves = false, zone = ist))
        assertTrue(Describe.movesWhenHostLeaves(Kinds.MINIPC, "minipc"))
        assertTrue(Describe.movesWhenHostLeaves(Kinds.MINIPC, null))
        assertFalse(Describe.movesWhenHostLeaves(Kinds.MINIPC, "ram"))
        assertFalse(Describe.movesWhenHostLeaves(Kinds.GPU, null))
        val ov = Overview.parse(
            JSONObject(
                """{"renting":[{"rental_id":"r1","kind":"minipc","state":"active","host":"A7F3","quit_at":"2026-12-05T09:00:00+00:00"},
                               {"rental_id":"r2","kind":"gpu","state":"active","host":"B1","quit_at":null}],
                    "hosting":[{"rental_id":"h1","kind":"minipc","state":"active","device":"C2","quit_at":"2026-12-05T09:00:00+00:00"}]}""",
            ),
        )
        assertEquals(listOf(at, null), ov.renting!!.map { it.quitAt })
        assertEquals(at, ov.hosting!!.single().quitAt)
        assertEquals("Moving to another host...", Describe.rentalState("failover"))
        assertEquals("the host left; it moved to another host", Describe.whyEnded("ended", "host_moved", Describe.Role.RENTER))
        assertEquals("you left; it moved to another host", Describe.whyEnded("ended", "host_moved", Describe.Role.HOST))
        assertEquals("the host stopped sharing (they told you before)", Describe.whyEnded("ended", "host_left", Describe.Role.RENTER))
        assertEquals("the host stopped sharing (they told the renter before)", Describe.whyEnded("ended", "host_left", Describe.Role.OTHER))
        assertEquals("you stopped sharing (you told them before)", Describe.whyEnded("ended", "host_left", Describe.Role.HOST))

        val events = TrustEvent.parseList(
            JSONArray(
                """[{"kind":"minipc","delta":-5,"reason":"quit_without_notice","at":"2026-12-05T10:00:00+00:00"},
                    {"kind":"minipc","delta":-2,"reason":"left_with_short_notice","at":"2026-12-05T09:00:00+00:00"},
                    {"kind":"renter","delta":1,"reason":"finished_job"},
                    {"kind":"gpu","delta":3,"reason":"something_new"},
                    {"kind":"gpu","reason":"no_delta"}]""",
            ),
        )
        assertEquals(4, events.size)
        assertEquals(
            listOf("Stopped sharing without notice", "Stopped sharing with short notice", "Finished a rental", "Trust Score went up"),
            events.map { Describe.trustReason(it.reason, it.delta) },
        )
        assertEquals("Trust Score went down", Describe.trustReason(null, -1))
        assertEquals("Shared with Bonus hours", Describe.trustReason("served_cash_hours", 2))
    }

    @Test
    fun ledgerGroupsOneLinePerRentalNewestFirst() {
        fun e(delta: Long, reason: String, rental: String?, at: String) = LedgerEntry(delta, reason, rental, Times.parse(at))
        val grouped = LedgerEntry.group(
            listOf(
                e(-1_000_000, "rent", "r1", "2026-12-05T10:03:00+00:00"),
                e(50_000_000, "ad_reward", null, "2026-12-05T10:02:30+00:00"),
                e(-1_000_000, "rent", "r1", "2026-12-05T10:02:00+00:00"),
                e(500_000, "earn", "r2", "2026-12-05T10:01:00+00:00"),
                e(50_000_000, "ad_reward", null, "2026-12-05T09:00:00+00:00"),
                e(-1_200_000, "rent", "r1", "2026-12-05T10:01:00+00:00"),
            ),
        )
        assertEquals(listOf("rent", "ad_reward", "earn", "ad_reward"), grouped.map { it.reason })
        assertEquals(-3_200_000L, grouped[0].deltaMicro)
        assertEquals(Times.parse("2026-12-05T10:03:00+00:00"), grouped[0].at)
        assertEquals("Rented memory", Describe.ledgerTitle(grouped[0], RentalInfo(Kinds.MINIPC, "ram")))
        assertEquals("Rented a computer", Describe.ledgerTitle(grouped[0], RentalInfo(Kinds.MINIPC, null)))
        assertEquals("Paid for renting", Describe.ledgerTitle(grouped[0], null))
        assertEquals("Earned from sharing", Describe.ledgerTitle(grouped[2], null))
    }

    @Test
    fun marketActivityShowsRequestsAndExplainsEndings() {
        val a = MarketActivity.parse(
            JSONObject(
                """{"now":"2026-12-05T03:35:09+00:00",
                "renting":[
                  {"rental_id":null,"kind":"minipc","purpose":"pc","host":"A7F3","renter":"9C2B","state":"active","spec":{"cores":4,"ram_gb":8},"minutes":25,"mine":false},
                  {"rental_id":"q1","kind":"gpu","host":"B1C2","renter":"1234","state":"requested","pay_with":"cash_hours","mine":true}],
                "history":[
                  {"rental_id":"r9","kind":"minipc","purpose":"ram","host":"A7F3","renter":"9C2B","state":"ended","spec":{"ram_gb":8},"minutes":130,"end_reason":"renter_stopped","mine":true,"pay_with":"cash_hours"},
                  {"rental_id":null,"kind":"gpu","host":"B1C2","renter":"5678","state":"denied","end_reason":"host_denied","mine":false},
                  {"rental_id":null,"kind":"storage","host":"D3","renter":"AB12","state":"ended","spec":{"gb":50},"minutes":5,"end_reason":"cash_removed","mine":false}]}""",
            ),
        )
        assertEquals(1_796_441_709_000L, a.now)
        assertEquals(listOf("active", "requested"), a.renting.map { it.state })
        assertTrue(States.isWaiting(a.renting[1].state))
        assertTrue(Pay.isCashHours(a.renting[1].payWith))
        assertEquals(listOf("r9", null, null), a.history.map { it.rentalId })
        assertTrue(States.neverRan(a.history[1].state, a.history[1].endReason))
        assertTrue(States.neverRan("ended", "renter_canceled"))
        assertFalse(States.neverRan(a.history[0].state, a.history[0].endReason))
        val mine = a.history[0]
        assertTrue(mine.mine)
        assertEquals("Memory, 8 GB", Describe.rentalWhat(mine.kind, mine.purpose, mine.spec))
        assertEquals("CPU + RAM, 4 cores, 8 GB", a.renting[0].let { Describe.rentalWhat(it.kind, it.purpose, it.spec) })
        assertEquals("you stopped it", Describe.whyEnded(mine.state, mine.endReason, Describe.Role.RENTER))
        assertEquals("the renter stopped it", Describe.whyEnded(mine.state, mine.endReason, Describe.Role.HOST))
        assertEquals("stopped when Cash credits were removed", Describe.whyEnded("ended", "cash_removed"))
        assertEquals("you ran out of credits", Describe.whyEnded("out_of_credit", null, Describe.Role.RENTER))
        assertEquals("your computer went offline", Describe.whyEnded("ended", "host_lost", Describe.Role.HOST))
        assertEquals("the host said no", Describe.whyEnded("denied", "host_denied", Describe.Role.RENTER))
        assertEquals("you said no", Describe.whyEnded("denied", "host_denied", Describe.Role.HOST))
        assertEquals("the host did not answer in time", Describe.whyEnded("denied", "request_expired", Describe.Role.RENTER))
        assertEquals("you did not answer in time", Describe.whyEnded("denied", "request_expired", Describe.Role.HOST))
        assertEquals("you canceled it", Describe.whyEnded("ended", "renter_canceled", Describe.Role.RENTER))
        assertEquals("the host said no", Describe.whyEnded("denied", null))
        assertEquals("Waiting for the host to say yes", Describe.rentalState("requested"))
        assertEquals("The host said no", Describe.rentalState("denied"))
        assertEquals("it ended", Describe.whyEnded("ended", "something_new"))
    }

    @Test
    fun v4ProfileHasBonusHoursButNoCashCredits() {
        val v4 = Profile.parse(
            JSONObject(
                """{"name":"Alice","credits_micro":250000000,"trust":5,"trust_by_kind":{"minipc":3,"gpu":1,"storage":0,"renter":2},
                "next_ad_at":"2026-12-05T03:40:09+00:00","ad_reward_micro":50000000,"fees":{"platform":0.5},
                "cash_hours":2.5,"cash_progress_micro":120000000,"cash_hour_micro":500000000}""",
            ),
        )
        assertEquals(250_000_000L, v4.creditsMicro)
        assertEquals(mapOf("minipc" to 3L, "gpu" to 1L, "storage" to 0L, "renter" to 2L), v4.trustByKind)
        assertEquals(0.5, v4.platformFee!!, 1e-9)
        assertEquals(1_796_442_009_000L, v4.nextAdAt)
        assertEquals(2.5, v4.cashHours!!, 1e-9)
        assertEquals(120_000_000L, v4.cashProgressMicro)
        assertEquals(500_000_000L, v4.cashHourMicro)

        val v3 = Profile.parse(
            JSONObject("""{"name":"Bob","credits_micro":1,"cash_micro":100000000,"cash_hours":1.5,"fees":{"platform":0.5,"cash":0.15}}"""),
        )
        assertEquals(1L, v3.creditsMicro)
        assertEquals(0.5, v3.platformFee!!, 1e-9)
        assertEquals(1.5, v3.cashHours!!, 1e-9)
        val old = Profile.parse(JSONObject("""{"name":"Carl"}"""))
        assertNull(old.creditsMicro)
        assertNull(old.platformFee)
        assertNull(old.cashHours)
        assertTrue(old.trustByKind.isEmpty())
    }

    @Test
    fun overviewReadsRequestsAndBonusHourRentals() {
        val ov = Overview.parse(
            JSONObject(
                """{"now":"2026-12-05T03:35:09+00:00","profile":{"name":"Alice"},
                "sharing":[{"device":"A7F3","device_name":"Desk PC","online":true,"kind":"minipc","share_as":"ram","active":true,"cap":{"ram_gb":16},"used":{"ram_gb":8},"accept_cash_hours":true}],
                "hosting":[{"rental_id":"h1","kind":"minipc","purpose":"ram","state":"active","role":"main","device":"A7F3","renter":"9C2B","spec":{"ram_gb":8},"earned_micro":1600000,"pay_with":"platform"},
                           {"rental_id":"h2","kind":"gpu","state":"requested","device":"B4","renter":"77AA","pay_with":"cash_hours","request_expires_at":"2026-12-05T03:45:09+00:00"}],
                "renting":[{"rental_id":"r1","kind":"minipc","state":"requested","pay_with":"cash_hours","host":"C9","hours_used":0},
                           {"rental_id":"r2","kind":"storage","state":"active","host":"D1","host_online":true,"spec":{"gb":50},"charged_micro":300000,"pay_with":"platform"},
                           {"rental_id":"r3","kind":"gpu","state":"active","host":"E2","pay_with":"cash_hours","hours_used":0.417}],
                "requests":[{"rental_id":"h2","kind":"gpu","purpose":"gpu","device":"B4","renter":"77AA","renter_trust":2,"spec":{"slots":1},
                             "cash_hours_available":3.5,"expires_at":"2026-12-05T03:45:09+00:00"},
                            {"kind":"gpu"}]}""",
            ),
        )
        assertEquals(setOf("A7F3", "B4"), ov.myDevices)
        assertEquals(listOf("h1", "h2"), ov.hosting!!.map { it.rentalId })
        assertTrue(Pay.isCashHours(ov.hosting!![1].payWith))
        assertEquals(listOf("r1", "r2", "r3"), ov.renting!!.map { it.rentalId })
        assertEquals(0.417, ov.renting!![2].hoursUsed!!, 1e-9)
        assertEquals(true, ov.sharing!!.single().acceptCashHours)
        val req = ov.requests!!.single()
        assertEquals("h2", req.rentalId)
        assertEquals("77AA", req.renter)
        assertEquals(2L, req.renterTrust)
        assertEquals(3.5, req.cashHoursAvailable!!, 1e-9)
        assertEquals(1_796_442_309_000L, req.expiresAt)
        assertEquals("16 GB RAM", Describe.amounts(ov.sharing!!.single().cap))
        assertEquals("4 cores, 8 GB RAM, 50 GB disk", Describe.amounts(mapOf("cores" to 4.0, "ram_gb" to 8.0, "disk_gb" to 50.0)))
        assertEquals("1 GPU slot", Describe.amounts(mapOf("slots" to 1.0)))
        assertNull(Describe.amounts(emptyMap()))

        val older = Overview.parse(JSONObject("""{"profile":{"name":"Alice"}}"""))
        assertNull(older.sharing)
        assertNull(older.renting)
        assertNull(older.requests)
        assertTrue(older.myDevices.isEmpty())
        assertFalse(older.profile == null)
    }
}
