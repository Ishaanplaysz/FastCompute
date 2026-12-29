package com.fastcompute.app.ads

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.fastcompute.app.BuildConfig
import com.fastcompute.app.data.AgeGroup
import com.fastcompute.app.data.AppLog
import com.fastcompute.app.data.Profile
import com.fastcompute.app.data.TermsDoc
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

/** Main thread only. Start the SDK once, then run just the latest still-wanted request. */
internal class AdLoadGate(private val initialize: (onReady: () -> Unit) -> Unit) {
    private var initialized = false
    private var pending: (() -> Unit)? = null
    var generation = 0
        private set

    fun invalidate() {
        generation++
    }

    fun load(request: (Int) -> Unit) {
        val gen = ++generation
        if (initialized) return request(gen)
        val alreadyStarting = pending != null
        pending = { if (gen == generation) request(gen) }
        if (!alreadyStarting) initialize {
            initialized = true
            val latest = pending
            pending = null
            latest?.invoke()
        }
    }
}

/** Mediation can deliver the reward and dismissal in either order. Dismissal alone never earns anything. */
internal class AdReward(private val waitForClose: Boolean, private val onEarned: () -> Unit) {
    private var earned = false
    private var closed = false

    fun onReward() {
        if (earned) return
        earned = true
        if (!waitForClose || closed) onEarned()
    }

    fun onClosed() {
        if (closed) return
        closed = true
        if (waitForClose && earned) onEarned()
    }
}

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
    private val loads = AdLoadGate { ready ->
        val main = Handler(Looper.getMainLooper())
        Thread { MobileAds.initialize(app) { main.post { ready() } } }.start()
    }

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
        if (status == Status.Loading || status == Status.Showing || (ad != null && !expired())) return
        ad = null
        status = Status.Loading
        problem = null
        loads.load(::loadAd)
    }

    private fun loadAd(gen: Int) {
        if (!consent.canRequestAds) {
            status = Status.Idle
            consent.request()
            return
        }
        debug("loading a non-personalized test ad (npa=1) for $audience")
        RewardedAd.load(app, BuildConfig.ADMOB_REWARDED_UNIT_ID, nonPersonalizedRequest(), object : RewardedAdLoadCallback() {
            override fun onAdLoaded(loaded: RewardedAd) {
                if (gen != loads.generation) return
                debug("test ad loaded")
                ad = loaded
                loadedAt = SystemClock.elapsedRealtime()
                status = Status.Ready
            }

            override fun onAdFailedToLoad(error: LoadAdError) {
                if (gen != loads.generation) return
                recordFailure("load", error)
                ad = null
                status = Status.Failed
                problem = loadProblem(error.domain, error.code)
            }
        })
    }

    private fun expired() = SystemClock.elapsedRealtime() - loadedAt >= MAX_AGE_MS

    /**
     * Shows the loaded ad. [userId] (the hub's id for this account) goes to AdMob's server-side verification, so a
     * verified reward reaches the right account on the hub. [onReward] runs when AdMob says the user earned the
     * reward (only then may the app ask the hub for credits). [onClosed] runs when the ad is gone. Returns false if
     * no ad is ready.
     */
    fun show(activity: Activity, userId: String?, onReward: () -> Unit, onClosed: () -> Unit): Boolean {
        if (!consent.canRequestAds) {
            dropReadyAd()
            preload()
            return false
        }
        val current = ad ?: return false
        ad = null
        if (expired()) {
            // AdMob ads expire about an hour after loading; showing an old one fails. Get a fresh one instead.
            status = Status.Idle
            preload()
            return false
        }
        if (!userId.isNullOrBlank()) {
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
                recordFailure("show", error)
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
        loads.invalidate()
        problem = null
        if (status != Status.Showing) {
            ad = null
            status = Status.Idle
        }
    }

    /** Debug builds only, for automated tests (no ids or personal data). */
    private fun debug(message: String) {
        if (BuildConfig.DEBUG) Log.d(TAG, message)
    }

    private fun recordFailure(stage: String, error: AdError) {
        val note = "ads: $stage failed (${error.domain}, code ${error.code})"
        AppLog.add(note)
        Log.w(TAG, note)
    }

    companion object {
        private const val TAG = "FastComputeAds"
        private const val MAX_AGE_MS = 55 * 60_000L

        internal fun audienceFor(profile: Profile, termsVersion: String?, legacyHub: Boolean): Audience? {
            if (!profile.hasTermsFields) {
                // A missing field on an unknown or current hub is not evidence of an adult account.
                return if (legacyHub && profile.ageGroup == null) Audience.Standard else null
            }
            if (termsVersion.isNullOrBlank() || TermsDoc.needsAgreement(profile, termsVersion)) return null
            return when (AgeGroup.fromWire(profile.ageGroup)) {
                AgeGroup.Adult -> Audience.Standard
                AgeGroup.MinorWithParent -> Audience.UnderAge
                null -> null
            }
        }

        internal fun loadProblem(domain: String, code: Int): String = when (if (domain == MobileAds.ERROR_DOMAIN) code else null) {
            AdRequest.ERROR_CODE_NO_FILL, AdRequest.ERROR_CODE_MEDIATION_NO_FILL -> "No ad right now. Try again in a minute."
            AdRequest.ERROR_CODE_NETWORK_ERROR -> "Could not reach the ad service. Check your connection and try again."
            AdRequest.ERROR_CODE_INVALID_REQUEST, AdRequest.ERROR_CODE_APP_ID_MISSING -> "Ads are not set up correctly. Please report this in Help."
            else -> "The ad did not load. Try again in a minute."
        }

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
