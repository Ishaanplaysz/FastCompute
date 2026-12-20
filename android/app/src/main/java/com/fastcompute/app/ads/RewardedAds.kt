package com.fastcompute.app.ads

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.fastcompute.app.BuildConfig
import com.google.ads.mediation.admob.AdMobAdapter
import com.google.android.gms.ads.AdError
import com.google.android.gms.ads.AdRequest
import com.google.android.gms.ads.FullScreenContentCallback
import com.google.android.gms.ads.LoadAdError
import com.google.android.gms.ads.MobileAds
import com.google.android.gms.ads.RequestConfiguration
import com.google.android.gms.ads.rewarded.RewardedAd
import com.google.android.gms.ads.rewarded.RewardedAdLoadCallback
import com.google.android.gms.ads.rewarded.ServerSideVerificationOptions

/**
 * AdMob rewarded ads: Google's TEST ad unit in debug builds, the real "Get credits" unit in release builds
 * (android/app/build.gradle.kts). Keeps one ad loaded in advance so "Watch an ad" starts right away. All calls
 * happen on the main thread.
 */
class RewardedAds(private val app: Application) {
    enum class Status { Idle, Loading, Ready, Failed, Showing }

    /** Who the ads are for. UnderAge: the account agreed as "under 18 with a parent" (child-safe ad settings). */
    enum class Audience { Standard, UnderAge }

    var status by mutableStateOf(Status.Idle)
        private set
    var problem by mutableStateOf<String?>(null)
        private set

    private var ad: RewardedAd? = null
    private var loadedAt = 0L
    private var initialized = false

    /** Google's privacy question (EEA, UK, Switzerland): no ad loads, and the ad SDK doesn't start, before it. */
    val consent = ConsentManager(app).also { c ->
        c.onChange = { ok ->
            if (ok) {
                // A new privacy choice: an ad loaded with the old answer is thrown away.
                dropReadyAd()
                preload()
            } else if (status != Status.Showing) {
                dropReadyAd()
                status = Status.Failed
                problem = c.problem
            }
        }
    }
    /** Null until the account's profile says who it is for: no ad loads before that. */
    private var audience: Audience? = null
    /** +1 when the audience changes: an ad that was loading for the old settings is thrown away. */
    private var loadGen = 0

    /**
     * Ad settings for the account in use. Under 18: tagged for users under the age of consent, family-friendly
     * ads only (rating G). Everyone gets non-personalized ads (npa=1). A ready ad from the old settings is dropped.
     */
    fun setAudience(next: Audience?) {
        if (next == audience) return
        audience = next
        dropReadyAd()
        if (next != null) {
            MobileAds.setRequestConfiguration(requestConfiguration(next))
            val cfg = MobileAds.getRequestConfiguration()
            debug("ad settings: $next (under-age tag ${cfg.tagForUnderAgeOfConsent}, max rating '${cfg.maxAdContentRating}')")
        }
        consent.setUnderAge(next?.let { it == Audience.UnderAge })
    }

    fun preload() {
        if (audience == null) return
        if (!consent.canRequestAds) {
            // Asks Google's privacy question if there is no answer yet; ads load when it is answered (onChange).
            consent.request()
            return
        }
        if (!initialized) {
            initialized = true
            // Google recommends initializing on a background thread.
            Thread { MobileAds.initialize(app) {} }.start()
        }
        if (ad != null || status == Status.Loading || status == Status.Showing) return
        status = Status.Loading
        problem = null
        val gen = loadGen
        debug("loading a non-personalized test ad (npa=1) for $audience")
        RewardedAd.load(app, BuildConfig.ADMOB_REWARDED_UNIT_ID, nonPersonalizedRequest(), object : RewardedAdLoadCallback() {
            override fun onAdLoaded(loaded: RewardedAd) {
                if (gen != loadGen) return
                debug("test ad loaded")
                ad = loaded
                loadedAt = System.currentTimeMillis()
                status = Status.Ready
            }

            override fun onAdFailedToLoad(error: LoadAdError) {
                if (gen != loadGen) return
                Log.w(TAG, "ad failed to load: code ${error.code} ${error.message}")
                ad = null
                status = Status.Failed
                problem = when (error.code) {
                    AdRequest.ERROR_CODE_NO_FILL, AdRequest.ERROR_CODE_MEDIATION_NO_FILL -> "No ad right now. Try again in a minute."
                    AdRequest.ERROR_CODE_NETWORK_ERROR -> "No internet connection. Try again when you are online."
                    else -> "The ad did not load. Try again in a minute."
                }
            }
        })
    }

    /**
     * Shows the loaded ad. [userId] (the hub's id for this account) goes to AdMob's server-side verification, so a
     * verified reward reaches the right account on the hub. [onReward] runs when AdMob says the user earned the
     * reward (only then may the app ask the hub for credits). [onClosed] runs when the ad is gone. Returns false if
     * no ad is ready.
     */
    fun show(activity: Activity, userId: String?, onReward: () -> Unit, onClosed: () -> Unit): Boolean {
        if (!consent.canRequestAds) return false
        val current = ad ?: return false
        ad = null
        if (System.currentTimeMillis() - loadedAt > MAX_AGE_MS) {
            // AdMob ads expire about an hour after loading; showing an old one fails. Get a fresh one instead.
            status = Status.Idle
            preload()
            return false
        }
        if (userId != null) {
            current.setServerSideVerificationOptions(ServerSideVerificationOptions.Builder().setUserId(userId).build())
            debug("server-side verification: user id set")
        }
        status = Status.Showing
        current.fullScreenContentCallback = object : FullScreenContentCallback() {
            override fun onAdShowedFullScreenContent() {
                debug("ad showing")
            }

            override fun onAdDismissedFullScreenContent() {
                debug("ad closed")
                status = Status.Idle
                onClosed()
                preload()
            }

            override fun onAdFailedToShowFullScreenContent(error: AdError) {
                Log.w(TAG, "ad failed to show: code ${error.code} ${error.message}")
                status = Status.Failed
                problem = "The ad could not be shown. Try again in a minute."
                onClosed()
            }
        }
        current.show(activity) {
            debug("reward earned")
            onReward()
        }
        return true
    }

    /** Throws away a ready ad (or one still loading) so the next one is asked for with the new settings. */
    private fun dropReadyAd() {
        loadGen++
        if (status != Status.Showing) {
            ad = null
            status = Status.Idle
        }
    }

    /** Debug builds only, for automated tests (no ids or personal data). */
    private fun debug(message: String) {
        if (BuildConfig.DEBUG) Log.d(TAG, message)
    }

    companion object {
        private const val TAG = "FastComputeAds"
        private const val MAX_AGE_MS = 55 * 60_000L

        /** The Terms promise non-personalized ads: every request asks AdMob for them ("npa" = "1"). */
        fun nonPersonalizedRequest(): AdRequest = AdRequest.Builder()
            .addNetworkExtrasBundle(AdMobAdapter::class.java, Bundle().apply { putString("npa", "1") })
            .build()

        fun requestConfiguration(audience: Audience): RequestConfiguration = RequestConfiguration.Builder().apply {
            if (audience == Audience.UnderAge) {
                setTagForUnderAgeOfConsent(RequestConfiguration.TAG_FOR_UNDER_AGE_OF_CONSENT_TRUE)
                setMaxAdContentRating(RequestConfiguration.MAX_AD_CONTENT_RATING_G)
            } else {
                setTagForUnderAgeOfConsent(RequestConfiguration.TAG_FOR_UNDER_AGE_OF_CONSENT_UNSPECIFIED)
                setMaxAdContentRating(RequestConfiguration.MAX_AD_CONTENT_RATING_UNSPECIFIED)
            }
        }.build()
    }
}
