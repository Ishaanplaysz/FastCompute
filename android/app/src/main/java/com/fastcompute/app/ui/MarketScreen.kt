package com.fastcompute.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.items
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.fastcompute.app.R
import com.fastcompute.app.data.Describe
import com.fastcompute.app.data.Format
import com.fastcompute.app.data.Kinds
import com.fastcompute.app.data.Offer
import com.fastcompute.app.data.RentalRequest
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap
import kotlinx.coroutines.delay

private const val DOT = " \u00B7 "

/** Market: who is sharing what right now, and who is renting what from whom. */
@Composable
fun MarketScreen(vm: AppViewModel, openDeveloper: (() -> Unit)?) {
    val state = vm.market

    // Live while the Market tab is on screen: refresh now and every 15 seconds.
    val lifecycleOwner = LocalLifecycleOwner.current
    LaunchedEffect(lifecycleOwner) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                vm.refreshMarket()
                delay(15_000)
            }
        }
    }
    // The list is already most trusted first: the top 3 (with a Trust Score) are "Recommended".
    val recommended = remember(state.offers) { state.offers.filter { it.trust != null }.take(3).map { it.offerId }.toSet() }
    val loaded = state.updatedAt != null
    val overview = vm.account.overview
    val requests = overview?.requests.orEmpty()
    // A clock for "8 min left" on the requests.
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(requests.isNotEmpty()) {
        while (requests.isNotEmpty()) {
            now = System.currentTimeMillis()
            delay(1_000)
        }
    }

    Column(Modifier.fillMaxSize()) {
        ScreenHeader(
            title = "Market",
            subtitle = updatedText(state.updatedAt)?.let { "$it${DOT}updates every 15 s" } ?: "Loading the market...",
            onRefresh = {
                vm.refreshMarket()
                vm.refreshAccount()
            },
            refreshing = state.loading,
            onLongPressTitle = openDeveloper,
        )
        PageList(Modifier.testTag("market_list")) {
            state.error?.let { item { Banner(it, Fc.Danger) } }

            // Seen first: people asking to use my computer with Bonus hours (I have 10 minutes to say yes or no).
            if (requests.isNotEmpty()) {
                val canAccept = !vm.tooOldToRentShare
                item { SectionTitle("Requests for you (${requests.size})", Modifier.testTag("requests_title")) }
                item {
                    Muted(
                        if (canAccept) "Someone wants to use your computer with Bonus hours. Say yes or no."
                        else "Someone wants to use your computer with Bonus hours.",
                    )
                }
                items(requests, key = { "req-" + it.rentalId }) { r ->
                    RequestCard(
                        r,
                        hubNow = now + vm.clockSkewMs,
                        busy = vm.actions.answering != null,
                        answeringThis = vm.actions.answering == r.rentalId,
                        canAccept = canAccept,
                        onAnswer = { accept -> vm.answerRequest(r.rentalId, accept) },
                        modifier = smoothItem(),
                    )
                }
            }

            item { SectionTitle("Sharing now", Modifier.testTag("sharing_title")) }
            if (state.offersNeedUpdate) item { Banner("The hub needs an update to show this.", modifier = Modifier.testTag("hub_needs_update")) }
            when {
                state.offers.isNotEmpty() -> items(state.offers, key = { "offer-" + it.offerId }) {
                    OfferRow(it, hubVersion = vm.hubInfo?.hub, recommended = it.offerId in recommended, modifier = smoothItem())
                }
                !loaded -> if (state.error == null) item { LoadingCards(count = 3) }
                !state.offersNeedUpdate -> item {
                    EmptyState(
                        "Nobody is sharing right now",
                        body = "Check again soon. New computers show up here by themselves.",
                        icon = R.drawable.ic_computer,
                        modifier = Modifier.testTag("sharing_empty"),
                    )
                }
            }

            item { SectionTitle("Renting now", Modifier.testTag("renting_title")) }
            val myDevices = overview?.myDevices
            // Requests for my computers are already at the top, with Yes / No.
            val requestIds = requests.map { it.rentalId }.toSet()
            val renting = state.renting?.filterNot { it.rentalId != null && it.rentalId in requestIds }
            when {
                state.rentingNeedsUpdate -> item { Banner("The hub needs an update to show this.", modifier = Modifier.testTag("activity_needs_update")) }
                renting == null -> item {
                    if (!loaded && state.error == null) LoadingCards(count = 2) else Muted("Not available right now.")
                }
                renting.isEmpty() -> item {
                    EmptyState(
                        "Nobody is renting right now",
                        body = "When someone rents a computer, you see it here.",
                        icon = R.drawable.ic_clock,
                        modifier = Modifier.testTag("renting_empty"),
                    )
                }
                else -> items(renting) { ActivityItem(it, finished = false, myDevices = myDevices) }
            }
        }
    }
}

@Composable
private fun OfferRow(offer: Offer, hubVersion: Int?, recommended: Boolean, modifier: Modifier = Modifier) {
    val online = offer.online != false
    // One item for TalkBack: the host, how much it is trusted, what it shares and the price.
    FcCard(modifier.semantics(mergeDescendants = true) {}.testTag("sharing_row")) {
        Row(verticalAlignment = Alignment.Top) {
            IconTile(kindIcon(offer.kind), if (online) Fc.AccentText else Fc.Muted)
            Spacer(Modifier.width(Gap.Medium))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Dot(if (online) Fc.Success else Fc.Muted, 8.dp, if (online) "Online" else "Offline")
                    Spacer(Modifier.width(6.dp))
                    Text(
                        Format.host(offer.host, offer.hostName),
                        style = MaterialTheme.typography.titleMedium,
                        color = Fc.Text,
                        modifier = Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        onTextLayout = logIfCut(Format.host(offer.host, offer.hostName)),
                    )
                    offer.trust?.let {
                        Spacer(Modifier.width(6.dp))
                        Pill("Trust $it", if (it > 0) Fc.Success else Fc.Muted)
                    }
                }
                // On its own line, so the host's name always fits (small phones too).
                if (recommended) {
                    Spacer(Modifier.height(6.dp))
                    Pill("Recommended", Fc.Accent, Modifier.testTag("recommended_badge"))
                }
                Spacer(Modifier.height(6.dp))
                Text(Describe.whatItIs(offer), style = MaterialTheme.typography.bodyLarge, color = Fc.Text, modifier = Modifier.testTag("sharing_what"))
                Describe.price(offer, hubVersion)?.let {
                    Spacer(Modifier.height(2.dp))
                    Text(it, style = MaterialTheme.typography.bodyMedium, color = Fc.Muted, modifier = Modifier.testTag("sharing_price"))
                }
                // Storage can't be paid with Bonus hours.
                if (offer.acceptCashHours == true && offer.kind != Kinds.STORAGE) {
                    Spacer(Modifier.height(Gap.Small))
                    Pill("Takes Bonus hours", Fc.Muted, Modifier.testTag("takes_cash_hours"))
                }
            }
        }
    }
}

/**
 * "Renter #9C2B wants to use your computer (Host #A7F3)" with Yes / No and the time left to answer. [canAccept] false:
 * this app version can't share any more (view only), so Yes is off and the card says why; No still works.
 */
@Composable
private fun RequestCard(
    r: RentalRequest,
    hubNow: Long,
    busy: Boolean,
    answeringThis: Boolean,
    canAccept: Boolean,
    onAnswer: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    FcCard(modifier.testTag("request_card"), border = Fc.Warning.copy(alpha = 0.6f), wash = Fc.Warning) {
        Row(verticalAlignment = Alignment.Top) {
            IconTile(kindIcon(r.kind), Fc.Warning)
            Spacer(Modifier.width(Gap.Medium))
            Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
                Text(
                    "${Format.renter(r.renter, r.renterName)} wants to use your computer" + (r.device?.let { " (${Format.host(it)})" } ?: ""),
                    style = MaterialTheme.typography.titleMedium,
                    color = Fc.Text,
                    modifier = Modifier.testTag("request_title"),
                )
                Spacer(Modifier.height(Gap.Tiny))
                Text(Describe.rentalWhat(r.kind, r.purpose, r.spec), style = MaterialTheme.typography.bodyLarge, color = Fc.Text)
            }
        }
        Spacer(Modifier.height(Gap.Medium))
        Row(Modifier.semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically) {
            r.expiresAt?.let {
                val left = it - hubNow
                Pill(Format.minutesLeft(left), if (left > 60_000) Fc.Warning else Fc.Danger, Modifier.testTag("request_time_left"))
                Spacer(Modifier.width(Gap.Small))
            }
            val about = listOfNotNull("Pays with Bonus hours", r.renterTrust?.let { "Trust $it" })
            Muted(about.joinToString(DOT), small = true)
        }
        Spacer(Modifier.height(Gap.Tiny))
        Muted("You get Trust Score, not credits.", small = true)
        if (!canAccept) {
            Spacer(Modifier.height(Gap.Small))
            Text(AppViewModel.TOO_OLD_TO_ANSWER, style = MaterialTheme.typography.bodyMedium, color = Fc.AccentText, modifier = Modifier.testTag("request_too_old"))
        }
        Spacer(Modifier.height(Gap.Medium))
        Row(horizontalArrangement = Arrangement.spacedBy(Gap.Small)) {
            PrimaryButton(
                "Yes",
                onClick = { onAnswer(true) },
                enabled = !busy && canAccept,
                busy = answeringThis,
                color = Fc.SuccessEmphasis,
                icon = R.drawable.ic_check,
                modifier = Modifier.weight(1f).testTag("request_yes"),
            )
            SecondaryButton(
                "No",
                onClick = { onAnswer(false) },
                enabled = !busy,
                contentColor = Fc.Danger,
                icon = R.drawable.ic_close,
                modifier = Modifier.weight(1f).testTag("request_no"),
            )
        }
    }
}
