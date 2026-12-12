package com.fastcompute.app

import com.fastcompute.app.data.AdAnswer
import com.fastcompute.app.data.AdState
import com.fastcompute.app.data.Format
import com.fastcompute.app.data.Profile
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Hub v9 ad safety: ad_status / claim_ad_reward / profile.ad, and the Wallet's timers. */
class AdSafetyTest {
    private fun state(json: String) = AdState.parse(JSONObject(json))!!

    @Test
    fun aHubAnswerIsReadCompletely() {
        val s = state(
            """{"status":"banned_6h","ok":false,"reward_micro":0,"credits_micro":250000000,
                "next_ad_at":"2026-12-07T10:00:00+00:00","retry_after_seconds":21599,"ban_expires_at":"2026-12-07T10:00:00+00:00",
                "notice":"  Ads are paused for 6 hours.  ","ads_in_window":12,"window_limit":35,"window_hours":3,
                "cooldown_seconds":300,"strikes":1,"ssv":true}""",
        )
        assertEquals(AdState.BANNED_6H, s.status)
        assertFalse(s.ok)
        assertEquals(250_000_000L, s.creditsMicro)
        assertEquals(21_599L, s.retryAfterSeconds)
        assertEquals(s.nextAdAt, s.banExpiresAt)
        assertEquals("Ads are paused for 6 hours.", s.notice)
        assertEquals(12, s.adsInWindow)
        assertEquals(35, s.windowLimit)
        assertEquals(3, s.windowHours)
        assertEquals(300, s.cooldownSeconds)
        assertEquals(1, s.strikes)
        assertTrue(s.ssv)
    }

    @Test
    fun answersWithoutAStatusComeFromOlderHubs() {
        // Hubs before v9 answer a claim with ok / credits / next_ad_at only: the app keeps the old way for them.
        assertNull(AdState.parse(JSONObject("""{"ok":true,"reward_micro":50000000,"next_ad_at":null}""")))
        assertNull(AdState.parse(JSONObject("""{"status":"  "}""")))
        assertNull(AdState.parse(null))
        // An empty notice is no notice; a timer can't be negative.
        val s = state("""{"status":"cooldown_active","notice":"","retry_after_seconds":-4}""")
        assertNull(s.notice)
        assertEquals(0L, s.retryAfterSeconds)
        assertFalse(s.ssv)
    }

    @Test
    fun eachStatusSaysWhatTheButtonDoes() {
        val allowed = state("""{"status":"allowed"}""")
        assertTrue(allowed.allowed)
        assertFalse(allowed.waits || allowed.blocksAccount)
        for (wait in listOf(AdState.COOLDOWN, AdState.LIMIT, AdState.WARNING, AdState.BANNED_6H)) {
            val s = state("""{"status":"$wait","retry_after_seconds":60}""")
            assertTrue(wait, s.waits)
            assertFalse(wait, s.allowed || s.blocksAccount)
        }
        for (ban in listOf(AdState.BANNED_90D, AdState.BANNED_PERMANENT)) {
            val s = state("""{"status":"$ban","notice":"This account is blocked from FastCompute."}""")
            assertTrue(ban, s.blocksAccount)
            assertFalse(ban, s.allowed || s.waits)
        }
        val pending = state("""{"status":"pending","notice":"Checking your reward."}""")
        assertFalse(pending.allowed || pending.waits || pending.blocksAccount)
    }

    @Test
    fun hubV14HasNoAdLimitButAsksStillHereAfterThreeHours() {
        // This app (V0.0.2.0+): no window_limit; after 3 hours without a break the hub says still_here (no timer).
        val s = state(
            """{"status":"still_here","ok":false,"reward_micro":0,"next_ad_at":null,"retry_after_seconds":null,
                "notice":"You have been watching ads for 3 hours. Still here? Tap Keep going to watch more.",
                "ads_in_window":36,"window_limit":null,"window_hours":3,"cooldown_seconds":300,"strikes":0,"ssv":false}""",
        )
        assertTrue(s.stillHere)
        assertFalse(s.allowed || s.waits || s.blocksAccount)
        assertNull(s.windowLimit)
        assertNull(s.retryAfterSeconds)
        assertEquals("You have been watching ads for 3 hours. Still here? Tap Keep going to watch more.", s.notice)
        assertFalse(state("""{"status":"allowed","window_limit":null}""").stillHere)
    }

    @Test
    fun aPaidClaimBecomesTheFiveMinuteWait() {
        val paid = state("""{"status":"allowed","ok":true,"reward_micro":50000000,"retry_after_seconds":300}""").afterClaim()
        assertEquals(AdState.COOLDOWN, paid.status)
        assertTrue(paid.waits)
        // Not paid, or no timer: nothing changes (ads are never assumed to be allowed, nor blocked).
        assertEquals(AdState.ALLOWED, state("""{"status":"allowed","ok":false}""").afterClaim().status)
        assertEquals(AdState.ALLOWED, state("""{"status":"allowed","ok":true}""").afterClaim().status)
        assertEquals(AdState.WARNING, state("""{"status":"warning","ok":false,"retry_after_seconds":300}""").afterClaim().status)
    }

    @Test
    fun timersCountFromWhenTheAnswerCame() {
        val a = AdAnswer(state("""{"status":"cooldown_active","retry_after_seconds":300}"""), receivedAt = 10_000L)
        assertEquals(300_000L, a.msLeft(10_000L))
        assertEquals(240_000L, a.msLeft(70_000L))
        assertEquals(0L, a.msLeft(310_000L))
        assertEquals(0L, a.msLeft(1_009_999L))
        assertNull(AdAnswer(state("""{"status":"allowed"}"""), 0L).msLeft(5_000L))
        // What the Wallet shows for each timer.
        assertEquals("4:59", Format.countdown(299_000))
        assertEquals("2:59:59", Format.countdown(3 * 3_600_000L - 1_000))
        assertEquals("5:59:59", Format.countdown(6 * 3_600_000L - 1_000))
    }

    @Test
    fun aWarningStaysOnScreenUntilItsWaitIsOver() {
        val warning = AdAnswer(state("""{"status":"warning","notice":"This time it is only a warning.","retry_after_seconds":600}"""), 1_000L)
        val cooldown = state("""{"status":"cooldown_active","notice":"Please wait 5 minutes between ads.","retry_after_seconds":590}""")
        // The refresh right after the warning: the hub says "wait", the app keeps the warning's words and the new timer.
        val kept = AdAnswer.next(warning, cooldown, 11_000L)
        assertEquals(AdState.WARNING, kept.state.status)
        assertEquals("This time it is only a warning.", kept.state.notice)
        assertEquals(590L, kept.state.retryAfterSeconds)
        assertEquals(11_000L, kept.receivedAt)
        // Once the warning's wait is over, or for any other answer, the hub's answer is shown as it is.
        assertEquals(AdState.COOLDOWN, AdAnswer.next(warning, cooldown, 601_000L).state.status)
        assertEquals(AdState.ALLOWED, AdAnswer.next(warning, state("""{"status":"allowed"}"""), 11_000L).state.status)
        assertEquals(AdState.COOLDOWN, AdAnswer.next(null, cooldown, 0L).state.status)
    }

    @Test
    fun theProfileCarriesTheAdAnswer() {
        val p = Profile.parse(
            JSONObject("""{"id":"u1","credits_micro":1,"next_ad_at":null,"ad":{"status":"limit_reached","retry_after_seconds":3600,"notice":"You watched 35 ads in 3 hours."}}"""),
        )
        assertEquals(AdState.LIMIT, p.ad!!.status)
        assertEquals(3600L, p.ad!!.retryAfterSeconds)
        assertNull(Profile.parse(JSONObject("""{"id":"u1","next_ad_at":"2026-12-05T03:40:09+00:00"}""")).ad)
    }
}
