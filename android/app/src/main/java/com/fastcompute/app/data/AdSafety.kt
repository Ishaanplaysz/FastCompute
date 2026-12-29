package com.fastcompute.app.data

import org.json.JSONObject

/**
 * Where this person stands with rewarded ads (hub v9: `ad_status()`, `claim_ad_reward()` and `profile.ad`).
 * [notice] is the hub's own simple words, shown as they are. [retryAfterSeconds] counts from when the answer came.
 * Hub v14 can send [STILL_HERE] until the person taps Keep going (`ad_keep_going()`); v15 has daily limits.
 */
data class AdState(
    val status: String,
    /** True only when this claim paid. */
    val ok: Boolean = false,
    val rewardMicro: Long? = null,
    val creditsMicro: Long? = null,
    val nextAdAt: Long? = null,
    val retryAfterSeconds: Long? = null,
    val banExpiresAt: Long? = null,
    val notice: String? = null,
    val adsInWindow: Int? = null,
    val windowLimit: Int? = null,
    val windowHours: Int? = null,
    val cooldownSeconds: Int? = null,
    val strikes: Int? = null,
    /** True: AdMob verifies with the hub. Missing is not permission for the app to claim. */
    val ssv: Boolean? = null,
) {
    /** The ad button may be used (the hub still decides when the reward comes). */
    val allowed: Boolean get() = status == ALLOWED

    /** The account is blocked (90 days or for good): the full-screen notice, nothing else. */
    val blocksAccount: Boolean get() = status == BANNED_90D || status == BANNED_PERMANENT

    /** A wait with a timer: the button stays off until the hub says "allowed" again. */
    val waits: Boolean get() = status == COOLDOWN || status == LIMIT || status == WARNING || status == BANNED_6H

    /** Hub v14: 3 hours of ads without a break: "Still here?" first; the person taps Keep going (ad_keep_going). */
    val stillHere: Boolean get() = status == STILL_HERE

    /** A paid claim answers "allowed" with the next ad's time: show it as the 5-minute wait it starts. */
    fun afterClaim(): AdState = if (ok && status == ALLOWED && retryAfterSeconds != null) copy(status = COOLDOWN) else this

    /** Use the preflight's mode only when allowed and not contradicted by the account's settings. */
    fun serverVerificationForAd(profileAd: AdState?): Boolean? {
        if (!allowed || (profileAd?.ssv != null && profileAd.ssv != ssv)) return null
        return ssv
    }

    /** This is an account-wide count, not a receipt for this particular view. A balance change or a wait proves neither. */
    fun recordedAdSince(before: AdState?): Boolean {
        val previous = before?.adsInWindow ?: return false
        return previous >= 0 && adsInWindow != null && adsInWindow > previous
    }

    companion object {
        const val ALLOWED = "allowed"
        const val COOLDOWN = "cooldown_active"
        const val LIMIT = "limit_reached"
        const val WARNING = "warning"
        const val BANNED_6H = "banned_6h"
        const val BANNED_90D = "banned_90d"
        const val BANNED_PERMANENT = "banned_permanent"
        const val PENDING = "pending"
        const val STILL_HERE = "still_here"

        /** Null when there is no answer about ads (hubs before v9 send no status). */
        fun parse(o: JSONObject?): AdState? {
            val status = o?.str("status")?.takeIf { it.isNotBlank() } ?: return null
            return AdState(
                status = status,
                ok = o.bool("ok") == true,
                rewardMicro = o.long("reward_micro"),
                creditsMicro = o.long("credits_micro"),
                nextAdAt = Times.parse(o.str("next_ad_at")),
                retryAfterSeconds = o.long("retry_after_seconds")?.coerceAtLeast(0),
                banExpiresAt = Times.parse(o.str("ban_expires_at")),
                notice = o.str("notice")?.trim()?.takeIf { it.isNotEmpty() },
                adsInWindow = o.long("ads_in_window")?.toInt(),
                windowLimit = o.long("window_limit")?.toInt(),
                windowHours = o.long("window_hours")?.toInt(),
                cooldownSeconds = o.long("cooldown_seconds")?.toInt(),
                strikes = o.long("strikes")?.toInt(),
                ssv = o.bool("ssv"),
            )
        }
    }
}

internal suspend fun HubClient.adStatus(account: Account): AdState =
    AdState.parse(rpc("ad_status", account = account) as? JSONObject) ?: throw HubException("The hub sent an empty answer.")

/** Only a complete client-payment answer confirms credits. Older hubs have neither status nor SSV. */
internal class AdClaim(reply: JSONObject?, legacy: Boolean) {
    private val answer = AdState.parse(reply)
    val state = answer?.afterClaim()
    val creditsMicro = reply?.long("credits_micro")
    val nextAdAt = Times.parse(reply?.str("next_ad_at"))
    val paidMicro = reply?.long("reward_micro")?.takeIf {
        it > 0 && reply.bool("ok") == true &&
            (if (legacy) !reply.has("status") && !reply.has("ssv") else answer?.serverVerificationForAd(null) == false)
    }
}

/** Null means no request was sent. An empty reply after a request is unconfirmed, not permission to claim again. */
internal suspend fun HubClient.claimAdRewardIfAllowed(
    account: Account,
    before: AdState?,
    profileAd: AdState?,
    legacy: Boolean,
): AdClaim? {
    if (!legacy && before?.serverVerificationForAd(profileAd) != false) return null
    return AdClaim(rpc("claim_ad_reward", account = account) as? JSONObject, legacy)
}

/**
 * An ad answer and when it arrived ([receivedAt]: SystemClock.elapsedRealtime(), which the phone's clock settings
 * can't change). Countdowns are measured from that moment.
 */
data class AdAnswer(val state: AdState, val receivedAt: Long) {
    /** Milliseconds until the hub's timer ends (0 = ended: ask the hub again), or null when there is no timer. */
    fun msLeft(now: Long): Long? = state.retryAfterSeconds?.let { (it * 1000 - (now - receivedAt)).coerceAtLeast(0) }

    companion object {
        /**
         * The answer to show when [state] arrives at [now] after [previous]. After a warning the hub only says "wait"
         * (cooldown_active), so the warning and its words stay on screen until that wait is over.
         */
        fun next(previous: AdAnswer?, state: AdState, now: Long): AdAnswer {
            val keepWarning = state.status == AdState.COOLDOWN && previous != null && previous.state.status == AdState.WARNING &&
                (previous.msLeft(now) ?: 0) > 0
            return AdAnswer(if (keepWarning) state.copy(status = AdState.WARNING, notice = previous!!.state.notice) else state, now)
        }
    }
}
