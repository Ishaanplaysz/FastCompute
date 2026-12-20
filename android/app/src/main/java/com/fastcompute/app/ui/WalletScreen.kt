package com.fastcompute.app.ui

import android.os.SystemClock
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.fastcompute.app.BuildConfig
import com.fastcompute.app.R
import com.fastcompute.app.ads.RewardedAds
import com.fastcompute.app.data.AdState
import com.fastcompute.app.data.Format
import com.fastcompute.app.data.Profile
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap

/** The wait between two ads (the hub's rule); the bar under "Next ad in 4:21" fills up over this time. */
private const val AD_WAIT_MS = 5 * 60_000L

/** Wallet: my credits, the "Watch an ad" button and my free Bonus hours. */
@Composable
fun WalletScreen(vm: AppViewModel, openDeveloper: (() -> Unit)?, onOpenCredits: () -> Unit) {
    LaunchedEffect(Unit) {
        vm.refreshAccount()
        vm.ads.preload()
    }
    // A clock for the timers: the phone's time (old hubs' next_ad_at) and the time since start-up (the hub's timers).
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    var elapsed by remember { mutableLongStateOf(SystemClock.elapsedRealtime()) }
    LaunchedEffect(Unit) {
        while (true) {
            now = System.currentTimeMillis()
            elapsed = SystemClock.elapsedRealtime()
            kotlinx.coroutines.delay(1000)
        }
    }
    val account = vm.account
    val profile = account.profile

    Column(Modifier.fillMaxSize()) {
        ScreenHeader(
            title = "Wallet",
            subtitle = updatedText(account.updatedAt),
            onRefresh = { vm.refreshAccount() },
            refreshing = account.loading,
            onLongPressTitle = openDeveloper,
        )
        PageColumn(Modifier.testTag("wallet_screen")) {
            account.error?.let { Banner(it, Fc.Danger) }
            // Hub v14: credits were taken back for cheating (the one warning before a ban), shown for 30 days.
            profile?.cheatWarnedAt?.takeIf { now - it < 30L * 24 * 3_600_000 }?.let {
                Banner(
                    "We took back credits that were got by cheating. This is your only warning: " +
                        "if it happens again, your account will be banned from FastCompute.",
                    Fc.Danger,
                    Modifier.testTag("cheat_warning"),
                )
            }
            CreditsBlock(vm, profile, now, elapsed)
            // Hubs without Bonus hours send no cash_hours: then the block is hidden.
            profile?.cashHours?.let { CashHoursBlock(it, profile) }
            NavGroup {
                NavRow(
                    "See your wallet history",
                    "Every time your credits or Bonus hours changed",
                    R.drawable.ic_history,
                    "open_credits",
                    onOpenCredits,
                    first = true,
                )
            }
            // The only fee text in the Wallet: what hosts receive when someone rents.
            val hostShare = profile?.platformFee?.takeIf { it in 0.0..1.0 }?.let { Format.percent(1 - it) } ?: "50%"
            Muted("When someone rents, the host gets $hostShare of the credits.", Modifier.testTag("fee_note"), small = true)
        }
    }
}

@Composable
private fun CreditsBlock(vm: AppViewModel, profile: Profile?, now: Long, elapsed: Long) {
    val activity = LocalActivity.current
    val claiming = vm.actions.claiming
    val checking = vm.adChecking
    val adStatus = vm.ads.status
    val reward = Format.credits(profile?.adRewardMicro ?: (50 * Format.MICRO))
    // Hub v9: the hub's answer about ads decides (allowed, a timer, a pause...). Older hubs: next_ad_at only.
    val safety = vm.adSafety
    val state = if (safety) vm.ad?.state else null
    val left = if (safety) vm.adMsLeft(elapsed) else null
    val oldWait = if (safety) 0L else vm.adWaitMs(now)
    // View only (older than the hub's active_min): the hub pays nothing for ads, so the ad button is off and says why.
    val viewOnly = vm.tooOldToRentShare
    FcCard(Modifier.testTag("platform_block"), wash = Fc.Accent) {
        // "Your credits 250.00 credits" is read as one item by TalkBack.
        Column(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconTile(R.drawable.ic_coins, Fc.AccentText, size = 36.dp)
                Spacer(Modifier.width(Gap.Medium))
                Text("Your credits", style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.weight(1f))
                if (BuildConfig.DEBUG) Pill("Test ads", Fc.Muted)
            }
            Spacer(Modifier.height(Gap.Medium))
            BigAmount(profile?.creditsMicro?.let { Format.credits(it) } ?: "-", "credits", valueTag = "platform_balance")
            Spacer(Modifier.height(Gap.Tiny))
            Muted("Use credits to rent computers. Share your PC to earn more.")
            // Hub v14: what a new account earned by sharing waits 24 hours, then it is added by itself.
            val held = profile?.heldMicro?.takeIf { it > 0 }
            if (held != null) {
                Spacer(Modifier.height(Gap.Small))
                Text(
                    "+${Format.credits(held)} credits on hold" + (profile?.heldUntil?.let { " until ${Format.dayAndTime(it, now)}" } ?: ""),
                    style = MaterialTheme.typography.bodyLarge,
                    color = Fc.Warning,
                    modifier = Modifier.testTag("held_credits"),
                )
                Muted("New accounts get what they earn by sharing 24 hours later.", small = true)
            }
        }
        Spacer(Modifier.height(Gap.Normal))
        HorizontalDivider(color = Fc.Border)
        Spacer(Modifier.height(Gap.Normal))
        // The hub's own words, above the button: a hint (yellow), a warning (orange), a pause (red), "Still here?" or the limit.
        val notice = state?.notice
        if (state != null && notice != null && !checking) {
            when {
                state.status == AdState.ALLOWED -> AdNote(notice, Fc.Warning, "ad_hint")
                state.status == AdState.WARNING -> AdNote(notice, Fc.Severe, "ad_warning")
                state.status == AdState.BANNED_6H -> AdNote(notice, Fc.Danger, "ad_paused")
                state.stillHere -> AdNote(notice, Fc.Accent, "ad_still_here")
                state.status == AdState.LIMIT -> AdNote(notice, Fc.Accent, "ad_limit")
                state.blocksAccount -> AdNote(notice, Fc.Danger, "ad_blocked")
            }
        }
        val waiting = if (safety) state?.allowed != true else oldWait > 0
        val canTap = profile != null && !waiting && !claiming && !checking && !viewOnly &&
            adStatus != RewardedAds.Status.Loading && adStatus != RewardedAds.Status.Showing
        if (state?.stillHere == true) {
            // Hub v14: after 3 hours of ads without a break the person answers "Still here?" before more ads.
            PrimaryButton(
                text = "Keep going",
                onClick = { vm.keepGoing() },
                enabled = profile != null && !claiming && !checking && !viewOnly,
                icon = R.drawable.ic_play,
                modifier = Modifier.fillMaxWidth().testTag("ad_keep_going"),
            )
        } else {
            PrimaryButton(
                text = "Watch an ad (+$reward credits)",
                onClick = { activity?.let { vm.watchAd(it) } },
                enabled = canTap,
                busy = claiming || checking,
                icon = R.drawable.ic_play,
                modifier = Modifier.fillMaxWidth().testTag("watch_ad"),
            )
        }
        Spacer(Modifier.height(Gap.Medium))
        if (!viewOnly) {
            Text(
                "+$reward credits - you keep all $reward, no fee",
                style = MaterialTheme.typography.bodyLarge,
                color = Fc.Success,
                modifier = Modifier.testTag("ad_no_fee"),
            )
            Spacer(Modifier.height(Gap.Tiny))
        }
        val timer = left?.takeIf { it > 0 && state?.waits == true }
        val line = when {
            profile == null -> "Loading your credits..."
            checking || state?.status == AdState.PENDING -> "Checking your reward..."
            claiming -> "Adding your credits..."
            viewOnly -> AppViewModel.TOO_OLD_FOR_ADS
            state != null && timer != null -> when (state.status) {
                AdState.LIMIT -> "More ads in ${Format.countdown(timer)}"
                AdState.BANNED_6H -> "Ads come back in ${Format.countdown(timer)}"
                else -> "Next ad in ${Format.countdown(timer)}"
            }
            // The timer ended: the hub is asked again (ads are never assumed to be allowed).
            state != null && state.waits -> "Checking..."
            state != null && state.stillHere -> "More ads after you tap Keep going."
            state != null && state.blocksAccount -> "Ads are off for this account."
            safety && state == null -> "Checking..."
            oldWait > 0 -> "Next ad in ${Format.countdown(oldWait)}"
            adStatus == RewardedAds.Status.Loading || adStatus == RewardedAds.Status.Idle -> "Getting an ad ready..."
            adStatus == RewardedAds.Status.Showing -> "Watch the whole ad to get your credits."
            adStatus == RewardedAds.Status.Failed -> vm.ads.problem ?: "No ad right now. Try again in a minute."
            else -> "Watch a short ad to get free credits. Then wait 5 minutes for the next one."
        }
        Text(
            line,
            style = MaterialTheme.typography.bodyMedium.merge(com.fastcompute.app.ui.theme.Digits),
            color = when {
                viewOnly -> Fc.AccentText
                state?.status == AdState.BANNED_6H || state?.blocksAccount == true -> Fc.Danger
                timer != null || oldWait > 0 -> Fc.Warning
                else -> Fc.Muted
            },
            modifier = Modifier.testTag("ad_status"),
        )
        // A bar that fills up while the wait runs out (it only shows time; it can't be dragged). None while view only.
        val barLeft = if (viewOnly) null else timer ?: oldWait.takeIf { it > 0 }
        if (barLeft != null) {
            Spacer(Modifier.height(Gap.Small))
            val cooldown = (state?.cooldownSeconds ?: 300) * 1000L
            val total = when (state?.status) {
                AdState.LIMIT -> (state?.windowHours ?: 3) * 3_600_000L
                AdState.BANNED_6H -> 6 * 3_600_000L
                null -> AD_WAIT_MS
                else -> cooldown
            }.coerceAtLeast(barLeft)
            ProgressBar(
                1f - barLeft.toFloat() / total,
                color = if (state?.status == AdState.BANNED_6H) Fc.Danger else Fc.Warning,
                modifier = Modifier.testTag("ad_wait_bar"),
                description = "Time until the next ad",
            )
        }
    }
}

/** The hub's own words about ads, on a soft card in [color], above the button. */
@Composable
private fun AdNote(text: String, color: androidx.compose.ui.graphics.Color, tag: String) {
    Banner(text, color, Modifier.testTag(tag))
    Spacer(Modifier.height(Gap.Medium))
}

/** Free Bonus hours (hub: cash_hours): earned by sharing, spent on hosts that take them (the host says yes first). */
@Composable
private fun CashHoursBlock(hours: Double, profile: Profile) {
    FcCard(Modifier.testTag("cash_hours_block"), wash = Fc.Success) {
        Column(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconTile(R.drawable.ic_hourglass, Fc.Success, size = 36.dp)
                Spacer(Modifier.width(Gap.Medium))
                Text("Bonus hours", style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.weight(1f))
            }
            Spacer(Modifier.height(Gap.Medium))
            BigAmount(
                Format.hours(hours),
                if (Format.hours(hours) == "1") "free Bonus hour" else "free Bonus hours",
                valueTag = "cash_hours",
            )
        }
        val progress = profile.cashProgressMicro
        val perHour = profile.cashHourMicro?.takeIf { it > 0 }
        if (progress != null && perHour != null) {
            Spacer(Modifier.height(Gap.Normal))
            ProgressBar(
                progress.toFloat() / perHour.toFloat(),
                color = Fc.Success,
                modifier = Modifier.testTag("cash_hour_meter"),
                description = "Credits to your next free Bonus hour",
            )
            Spacer(Modifier.height(Gap.Small))
            Text(
                "${Format.credits(progress)} of ${Format.credits(perHour)} credits to your next free Bonus hour",
                style = MaterialTheme.typography.bodyLarge,
                color = Fc.Text,
                modifier = Modifier.testTag("cash_hour_progress"),
            )
        }
        Spacer(Modifier.height(Gap.Small))
        Muted(
            "Every ${Format.credits(perHour ?: 500 * Format.MICRO)} credits you earn by sharing = 1 free Bonus hour.",
            Modifier.testTag("cash_hours_rule"),
        )
    }
}
