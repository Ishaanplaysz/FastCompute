package com.fastcompute.app

import com.fastcompute.app.ads.AdReward
import com.fastcompute.app.ads.RewardedAds
import com.fastcompute.app.data.Account
import com.fastcompute.app.data.AccountStore
import com.fastcompute.app.data.AdAnswer
import com.fastcompute.app.data.AdClaim
import com.fastcompute.app.data.AdState
import com.fastcompute.app.data.HubClient
import com.fastcompute.app.data.HubConfig
import com.fastcompute.app.data.HubException
import com.fastcompute.app.data.HubSettings
import com.fastcompute.app.data.Overview
import com.fastcompute.app.data.Profile
import com.fastcompute.app.data.TermsDoc
import com.fastcompute.app.data.adStatus
import com.fastcompute.app.data.claimAdRewardIfAllowed
import com.fastcompute.app.ui.WalletAd
import com.fastcompute.app.ui.recordedAdMessage
import com.fastcompute.app.ui.walletMessage
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/** Debug test login and Wallet over loopback HTTP. Supply callbacks, never initialize or contact the ads SDK. */
class WalletRewardsTest {
    private val hub = ScriptedHub()
    private val client = HubClient({ HubConfig(hub.url, HubSettings.keyFor(hub.url), true) }, AccountStore(MemPrefs()))
    private lateinit var account: Account
    private lateinit var profile: Profile
    private val allowed = """{"status":"allowed","ssv":false,"ok":false,"ads_in_window":0}"""
    private val claims get() = hub.requests.filter { it.path == "/rest/v1/rpc/claim_ad_reward" }

    @After
    fun close() = hub.close()

    private suspend fun login(ad: String = allowed) {
        val terms = TermsDoc.parse(File("..").resolve("..").resolve("legal").resolve(TermsDoc.ASSET).readText()).version
        hub.answers["/auth/v1/dev-login"] = 200 to """{"access_token":"test-session","user":{"id":"alice"}}"""
        account = client.devLogin("Alice Test")
        client.store.setCurrent(hub.url, account.key)
        hub.answers["/rest/v1/rpc/account_overview"] = 200 to """{"profile":{"id":"alice","name":"Alice Test",
            "credits_micro":200000000,"ad_reward_micro":50000000,"terms_version":"$terms","age_group":"adult","ad":$ad}}"""
        profile = requireNotNull(Overview.parse(client.rpc("account_overview") as JSONObject).profile)
        assertEquals(account.userId, profile.id)
        assertEquals(RewardedAds.Audience.Standard, RewardedAds.audienceFor(profile, terms, legacyHub = false))
    }

    private suspend fun status(body: String): AdState {
        hub.answers["/rest/v1/rpc/ad_status"] = 200 to body
        return client.adStatus(account)
    }

    private suspend fun claim(before: AdState?) = client.claimAdRewardIfAllowed(account, before, profile.ad, legacy = false)

    private fun wallet(
        state: AdState?,
        elapsed: Long = 0L,
        busy: Boolean = false,
        restriction: String? = null,
        sdk: RewardedAds.Status = RewardedAds.Status.Ready,
    ) = WalletAd(profile, state?.let { AdAnswer(it, 0) }, elapsed, null, restriction, busy, sdk, null)

    @Test
    fun earnedSamplePaysOnceThenTheExpiredTimerNeedsAFreshAnswer() = runBlocking {
        login()
        val before = status(allowed)
        assertEquals("Watch an ad (+50 credits)", wallet(before).label)
        assertTrue(wallet(before).enabled)
        hub.answers["/rest/v1/rpc/claim_ad_reward"] = 200 to """{"status":"allowed","ok":true,"ssv":false,
            "reward_micro":50000000,"credits_micro":250000000,"ads_in_window":1,"retry_after_seconds":300}"""
        var request: Deferred<AdClaim?>? = null
        val ad = AdReward(waitForClose = requireNotNull(before.serverVerificationForAd(profile.ad))) {
            request = async { claim(before) }
        }
        ad.onReward()
        ad.onClosed()
        ad.onReward()
        val paid = requireNotNull(request?.await())
        assertEquals("+50 credits added", paid.walletMessage(retry = false, otherAccount = null))
        assertEquals(250_000_000L, paid.creditsMicro)
        assertEquals("Next ad in 4:59", wallet(paid.state, 1_000).line)
        assertFalse(wallet(paid.state, 299_999).enabled)
        val expired = wallet(paid.state, 300_000, sdk = RewardedAds.Status.Loading)
        assertEquals("Check again", expired.label)
        assertTrue(expired.enabled)
        assertNull(claim(paid.state))
        assertEquals(WalletAd.Action.Watch, wallet(status(allowed)).action)
        assertEquals("Bearer test-session", claims.single().headers["authorization"])
        assertEquals(BuildConfig.HUB_VERSION, claims.single().headers["x-fastcompute-version"])
    }

    @Test
    fun missingStatusAndInconsistentVerificationOfferRecoveryWithoutClaiming() = runBlocking {
        login(ad = "null")
        for (body in listOf(null, "{}")) {
            if (body != null) hub.answers["/rest/v1/rpc/ad_status"] = 200 to body
            try {
                client.adStatus(account)
                fail("Missing function or missing status must not authorize an ad")
            } catch (e: HubException) {
                assertEquals(if (body == null) 404 else 0, e.status)
            }
            assertEquals(WalletAd.Action.Check, wallet(null).action)
            assertNull(claim(null))
        }
        val missing = status("""{"status":"allowed"}""")
        assertEquals("Check again", wallet(missing).label)
        assertNull(claim(missing))
        profile = profile.copy(ad = status(allowed))
        val conflict = status("""{"status":"allowed","ssv":true}""")
        assertEquals("Refresh Wallet", wallet(conflict).label)
        assertNull(claim(conflict))
        assertTrue(claims.isEmpty())
    }

    @Test
    fun limitsRestrictionsAndBansNeverEnableWatchingOrClaiming() = runBlocking {
        login()
        val limit = status("""{"status":"limit_reached","ssv":false,"retry_after_seconds":90}""")
        assertEquals("More ads in 1:30", wallet(limit).line)
        assertFalse(wallet(limit).enabled)
        assertNull(claim(limit))
        val stillHere = status("""{"status":"still_here","ssv":false}""")
        assertEquals(WalletAd.Action.KeepGoing, wallet(stillHere).action)
        val restricted = wallet(stillHere, restriction = "Update FastCompute to earn credits from ads.")
        assertFalse(restricted.enabled)
        assertEquals("Update FastCompute to earn credits from ads.", restricted.line)
        assertNull(claim(stillHere))
        val blocked = status("""{"status":"banned_90d","ssv":false}""")
        assertFalse(wallet(blocked).enabled)
        assertEquals("Ads are off for this account.", wallet(blocked).line)
        assertNull(claim(blocked))
        assertTrue(claims.isEmpty())
    }

    @Test
    fun missingDeniedOrContradictoryClaimRepliesDoNotAnnounceCredits() = runBlocking {
        login()
        for (body in listOf(
            "null",
            """{"ok":true,"reward_micro":50000000}""",
            """{"status":"allowed","ok":true,"ssv":false}""",
            """{"status":"allowed","ok":true,"reward_micro":50000000,"ssv":true}""",
            """{"status":"cooldown_active","ok":false,"reward_micro":0,"credits_micro":250000000,"ssv":false}""",
            """{"status":"cooldown_active","ok":true,"reward_micro":50000000,"ssv":false}""",
        )) {
            hub.answers["/rest/v1/rpc/claim_ad_reward"] = 200 to body
            val result = requireNotNull(claim(status(allowed)))
            assertNull(body, result.paidMicro)
            assertEquals(body, "Reward not confirmed yet. Check your Wallet history later.", result.walletMessage(false, null))
        }
    }

    @Test
    fun pendingRewardAllowsCheckingNotASecondClaim() = runBlocking {
        login()
        hub.answers["/rest/v1/rpc/claim_ad_reward"] = 200 to """{"status":"pending","ssv":true,"ok":false,"reward_micro":0}"""
        val pending = requireNotNull(claim(status(allowed)))
        assertNull(pending.walletMessage(false, null))
        val polling = wallet(pending.state, busy = true)
        assertFalse(polling.enabled)
        assertEquals("Checking your reward...", polling.line)
        val stopped = wallet(pending.state)
        assertEquals("Check again", stopped.label)
        assertTrue(stopped.enabled)
        assertTrue(stopped.line.startsWith("Reward not confirmed"))
        assertNull(claim(pending.state))
        assertEquals(1, claims.size)
    }

    @Test
    fun serverVerificationChecksAccountActivityWithoutClaimingOrPromisingAPayout() = runBlocking {
        val server = """{"status":"allowed","ssv":true,"ads_in_window":1,"credits_micro":200000000}"""
        login(server)
        val before = status(server)
        assertTrue(wallet(before).enabled)
        assertNull(claim(before))
        val wait = status("""{"status":"cooldown_active","ssv":true,"ads_in_window":1,"credits_micro":250000000}""")
        assertNull(wait.recordedAdMessage(before))
        val recorded = status("""{"status":"cooldown_active","ssv":true,"ads_in_window":2,"credits_micro":250000000}""")
        assertEquals("An ad was recorded. Check your Wallet history for credits.", recorded.recordedAdMessage(before))
        assertTrue(claims.isEmpty())
    }
}
