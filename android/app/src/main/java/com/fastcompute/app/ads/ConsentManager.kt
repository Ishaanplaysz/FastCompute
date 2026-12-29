package com.fastcompute.app.ads

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.fastcompute.app.BuildConfig
import com.fastcompute.app.MainActivity
import com.fastcompute.app.data.AppLog
import com.google.android.ump.ConsentDebugSettings
import com.google.android.ump.ConsentInformation
import com.google.android.ump.ConsentRequestParameters
import com.google.android.ump.FormError
import com.google.android.ump.UserMessagingPlatform
import java.lang.ref.WeakReference

/**
 * Google's User Messaging Platform (UMP): where the law asks for it (EEA, UK, Switzerland, and any other place the
 * AdMob "Privacy & messaging" page turns on), Google's privacy form is shown before the first ad. No ad may load
 * or show, and the ad SDK is not started, until [canRequestAds] is true. The question is asked again on every app
 * start once the account is known (Google's rule), because the under-18 tag is part of it: under-18 accounts are
 * tagged "under the age of consent" and get no consent form. Main thread only.
 */
class ConsentManager(private val app: Application) {
    enum class State { Waiting, Asking, Ready, Blocked }

    var state by mutableStateOf(State.Waiting)
        private set

    /** True when Google says the app must offer "Privacy choices" (a row in the Me screen). */
    var privacyOptionsRequired by mutableStateOf(false)
        private set

    /** Why ads can't start, in simple words (only when [state] is Blocked). */
    var problem by mutableStateOf<String?>(null)
        private set

    val canRequestAds: Boolean get() = state == State.Ready && info.canRequestAds()

    /** Runs when asking ends or the person changed their privacy choices. true = ads may load now. */
    var onChange: ((Boolean) -> Unit)? = null

    private val info: ConsentInformation = UserMessagingPlatform.getConsentInformation(app)
    /** The app's screen while it is in front: Google's forms need it. */
    private var screen: WeakReference<Activity>? = null
    /** Null while no account is known (signed out): nothing is asked then. */
    private var underAge: Boolean? = null
    /** Ask as soon as the app's screen is in front. */
    private var wanted = false
    /** +1 for every new ask: the answer of an old one (another account) is ignored. */
    private var gen = 0

    init {
        app.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) {
                if (activity !is MainActivity) return
                screen = WeakReference(activity)
                if (wanted) ask()
            }

            override fun onActivityPaused(activity: Activity) {
                if (screen?.get() === activity) screen = null
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivityStarted(activity: Activity) = Unit
            override fun onActivityStopped(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        })
    }

    /** The account in use: under 18 (true), adult (false) or none (null, signed out). A change asks again. */
    fun setUnderAge(value: Boolean?) {
        if (value == underAge && state != State.Waiting) return
        underAge = value
        gen++
        state = State.Waiting
        privacyOptionsRequired = false
        problem = null
        wanted = value != null
        if (wanted) ask()
    }

    /** Ads are wanted (Wallet opened, "Watch an ad" tapped): ask now if there is no answer yet. */
    fun request() {
        if (underAge == null || canRequestAds || state == State.Asking) return
        wanted = true
        ask()
    }

    /** Me > "Privacy choices": Google's form to change the answer. */
    fun showPrivacyOptions(activity: Activity, onError: (String) -> Unit) {
        if (!privacyOptionsRequired || state == State.Asking) return
        val mine = ++gen
        state = State.Asking
        UserMessagingPlatform.showPrivacyOptionsForm(activity) { error ->
            if (mine != gen) return@showPrivacyOptionsForm
            done(mine, error, ask = false)
            if (error != null) onError(formProblem(error.errorCode))
        }
    }

    private fun ask() {
        val tag = underAge ?: return
        if (state == State.Asking) return
        val activity = screen?.get()?.takeUnless { it.isFinishing || it.isDestroyed } ?: return
        wanted = false
        state = State.Asking
        val mine = ++gen
        info.requestConsentInfoUpdate(activity, params(tag), updated@{
            if (mine != gen) return@updated
            val now = screen?.get()?.takeUnless { it.isFinishing || it.isDestroyed }
            if (now == null) {
                // The app went to the background: show the form (if needed) when it comes back.
                done(mine, null, ask = !info.canRequestAds())
                return@updated
            }
            UserMessagingPlatform.loadAndShowConsentFormIfRequired(now) { error -> done(mine, error, ask = false) }
        }, { error -> done(mine, error, ask = false) })
    }

    private fun done(mine: Int, error: FormError?, ask: Boolean) {
        if (mine != gen) return
        if (error != null) {
            val note = "ads: consent failed (UMP code ${error.errorCode})"
            AppLog.add(note)
            Log.w(TAG, note)
        }
        privacyOptionsRequired = info.privacyOptionsRequirementStatus == ConsentInformation.PrivacyOptionsRequirementStatus.REQUIRED
        // After an error Google keeps the answer from the last time, so ads may still be fine.
        val ok = info.canRequestAds()
        state = if (ok) State.Ready else State.Blocked
        problem = when {
            ok -> null
            error != null -> formProblem(error.errorCode)
            else -> NEED_CHOICE
        }
        wanted = ask
        if (BuildConfig.DEBUG) Log.d(TAG, "consent: can request ads $ok, privacy choices ${if (privacyOptionsRequired) "needed" else "not needed"}")
        onChange?.invoke(ok)
    }

    private fun params(underAge: Boolean): ConsentRequestParameters {
        val builder = ConsentRequestParameters.Builder().setTagForUnderAgeOfConsent(underAge)
        // Debug builds only, and only when built with -Pfastcompute.consentTest (see build.gradle.kts).
        val geography = when (BuildConfig.CONSENT_TEST_GEOGRAPHY) {
            "eea" -> ConsentDebugSettings.DebugGeography.DEBUG_GEOGRAPHY_EEA
            "us" -> ConsentDebugSettings.DebugGeography.DEBUG_GEOGRAPHY_REGULATED_US_STATE
            "other" -> ConsentDebugSettings.DebugGeography.DEBUG_GEOGRAPHY_OTHER
            else -> null
        }
        if (BuildConfig.DEBUG && geography != null) {
            val debug = ConsentDebugSettings.Builder(app).setDebugGeography(geography)
            if (BuildConfig.CONSENT_TEST_DEVICE.isNotEmpty()) debug.addTestDeviceHashedId(BuildConfig.CONSENT_TEST_DEVICE)
            builder.setConsentDebugSettings(debug.build())
        }
        return builder.build()
    }

    companion object {
        private const val TAG = "FastComputeAds"
        private const val NEED_CHOICE = "Ads need your privacy choice first. Tap Watch an ad to choose."

        internal fun formProblem(code: Int): String = when (code) {
            FormError.ErrorCode.INTERNET_ERROR -> "Could not load privacy choices. Check your connection and try again."
            FormError.ErrorCode.TIME_OUT -> "Loading privacy choices took too long. Try again in a minute."
            else -> "Could not open privacy choices. Please try again or report this in Help."
        }
    }
}
