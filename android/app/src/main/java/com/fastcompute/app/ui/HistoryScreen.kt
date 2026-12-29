package com.fastcompute.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fastcompute.app.R
import com.fastcompute.app.data.ActivityRow
import com.fastcompute.app.data.Describe
import com.fastcompute.app.data.Format
import com.fastcompute.app.data.LedgerEntry
import com.fastcompute.app.data.RentalInfo
import com.fastcompute.app.data.States
import com.fastcompute.app.ui.theme.Digits
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap
import com.fastcompute.app.ui.theme.MaxContentWidth

private const val DOT = " \u00B7 "

/** History: my finished rentals, my credit changes, and everyone's finished rentals (last 7 days). */
@Composable
fun HistoryScreen(vm: AppViewModel, openDeveloper: (() -> Unit)?) {
    LaunchedEffect(vm.current?.key) { vm.refreshHistory() }
    var reporting by rememberSaveable { mutableStateOf<String?>(null) }
    val report: (String) -> Unit = {
        vm.clearTicket()
        reporting = it
    }
    reporting?.let { id -> ReportUserDialog(vm, id, onClose = { reporting = null; vm.clearTicket() }) }
    val state = vm.history
    val segment = vm.historySegment
    val now = System.currentTimeMillis()
    // My computers: to tell "you rented" from "you shared" on my rows.
    val overview = vm.account.overview
    val myDevices = overview?.myDevices
    // What each of my rentals was, to name credit changes ("Rented a RAM part").
    val rentalInfo = remember(state.finished, state.mineNow, state.mineFinished, overview) {
        val fromActivity = (state.finished.orEmpty() + state.mineNow.orEmpty() + state.mineFinished.orEmpty())
            .mapNotNull { r -> r.rentalId?.let { it to RentalInfo(r.kind, r.purpose) } }
        val fromOverview = overview?.renting.orEmpty().mapNotNull { r -> r.rentalId?.let { it to RentalInfo(r.kind, r.purpose) } } +
            overview?.hosting.orEmpty().mapNotNull { r -> r.rentalId?.let { it to RentalInfo(r.kind, r.purpose) } }
        (fromOverview + fromActivity).toMap()
    }
    // Bonus hours spent per rental: from the wallet history, else from my rentals in account_overview.
    val hoursUsed = remember(state.credits, overview) {
        overview?.renting.orEmpty().mapNotNull { r -> r.rentalId?.let { id -> r.hoursUsed?.let { id to it } } }.toMap() + state.hoursUsedByRental
    }
    val loaded = state.updatedAt != null
    // Nothing yet and no error: grey cards while the first answer comes.
    val firstLoad = !loaded && state.error == null

    Column(Modifier.fillMaxSize()) {
        ScreenHeader(
            title = "History",
            subtitle = updatedText(state.updatedAt) ?: "Loading...",
            onRefresh = { vm.refreshHistory() },
            refreshing = state.loading,
            onLongPressTitle = openDeveloper,
        )
        // The three lists stay one tap away while the list scrolls.
        Column(Modifier.fillMaxWidth().background(Fc.Background), horizontalAlignment = Alignment.CenterHorizontally) {
            SegmentedControl(
                options = HistorySegment.entries,
                selected = segment,
                label = { it.label },
                tag = { it.tag },
                onSelect = { vm.historySegment = it },
                modifier = Modifier.widthIn(max = MaxContentWidth + Gap.Huge).padding(start = Gap.Normal, end = Gap.Normal, top = Gap.Medium, bottom = Gap.Small),
            )
            HorizontalDivider(color = Fc.Border.copy(alpha = 0.5f))
        }
        PageList(Modifier.testTag("history_list")) {
            state.error?.let { item { Banner(it, Fc.Danger) } }

            when (segment) {
                HistorySegment.Mine -> {
                    val nowRows = state.mineNow
                    val doneRows = state.mineFinished
                    when {
                        state.finishedNeedsUpdate && doneRows == null -> item { Banner("The hub needs an update to show this.") }
                        doneRows == null -> item { if (firstLoad) LoadingCards(count = 3) else Muted("Not available right now.") }
                        nowRows.isNullOrEmpty() && doneRows.isEmpty() -> item {
                            EmptyState(
                                "Nothing yet",
                                body = "When you rent or share something, it shows up here.",
                                icon = R.drawable.ic_history,
                                modifier = Modifier.testTag("history_empty"),
                            )
                        }
                        else -> {
                            if (!nowRows.isNullOrEmpty()) {
                                item { SectionTitle("Now", Modifier.testTag("mine_now_title")) }
                                items(nowRows) { ActivityItem(it, finished = false, myDevices = myDevices, now = now, hoursUsed = it.rentalId?.let(hoursUsed::get), onReport = report) }
                            }
                            item { SectionTitle("Finished", Modifier.testTag("mine_finished_title")) }
                            item { Muted("The last 7 days, as renter and as host.", small = true) }
                            if (doneRows.isEmpty()) {
                                item { EmptyState("Nothing finished in the last 7 days", icon = R.drawable.ic_clock) }
                            }
                            items(doneRows) { ActivityItem(it, finished = true, myDevices = myDevices, now = now, hoursUsed = it.rentalId?.let(hoursUsed::get), onReport = report) }
                        }
                    }
                }
                HistorySegment.Everyone -> {
                    item { Muted("What people did on FastCompute. Names stay hidden unless someone chooses to show one.", Modifier.testTag("everyone_intro")) }
                    val rows = state.finished
                    when {
                        state.finishedNeedsUpdate -> item { Banner("The hub needs an update to show this.") }
                        rows == null -> item { if (firstLoad) LoadingCards(count = 3) else Muted("Not available right now.") }
                        rows.isEmpty() -> item {
                            EmptyState("Nothing happened in the last 7 days", icon = R.drawable.ic_clock, modifier = Modifier.testTag("history_empty"))
                        }
                        else -> Describe.byDay(rows, now).forEach { (day, list) ->
                            item(key = "day-" + day.tag) { SectionTitle(day.label, Modifier.testTag("everyone_" + day.tag)) }
                            items(list) { EveryoneRow(it, Describe.roleOf(it, myDevices), now) }
                        }
                    }
                }
                HistorySegment.Credits -> {
                    item { Muted("Every time your credits or Bonus hours went up or down.", small = true) }
                    val rows = state.credits
                    when {
                        state.creditsNeedUpdate -> item { Banner("The hub needs an update to show this.") }
                        rows == null -> item { if (firstLoad) LoadingCards(count = 3) else Muted("Not available right now.") }
                        rows.isEmpty() -> item {
                            EmptyState(
                                "No changes yet",
                                body = "Watch an ad or share your PC, and it shows up here.",
                                icon = R.drawable.ic_coins,
                                modifier = Modifier.testTag("history_empty"),
                            )
                        }
                        else -> items(rows) { CreditRow(it, it.rentalId?.let { id -> rentalInfo[id] }, now) }
                    }
                }
            }
        }
    }
}

@Composable
private fun CreditRow(entry: LedgerEntry, info: RentalInfo?, now: Long) {
    val up = entry.deltaMicro >= 0
    FcCard(Modifier.semantics(mergeDescendants = true) {}.testTag("credit_row")) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconTile(if (entry.isHours) R.drawable.ic_hourglass else R.drawable.ic_coins, if (up) Fc.Success else Fc.Muted, size = 36.dp)
            Spacer(Modifier.width(Gap.Medium))
            Column(Modifier.weight(1f)) {
                val title = Describe.ledgerTitle(entry, info)
                Text(
                    title,
                    style = MaterialTheme.typography.titleSmall,
                    color = Fc.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    onTextLayout = logIfCut(title),
                    modifier = Modifier.testTag("credit_title"),
                )
                entry.at?.let { Muted(Format.dayAndTime(it, now), small = true) }
                // Hub v14: what a new account earned waits 24 hours; earnings got by cheating are taken back.
                val hold = when (entry.hold) {
                    LedgerEntry.HELD -> "On hold" + (entry.holdUntil?.let { " until " + Format.dayAndTime(it, now) } ?: "")
                    LedgerEntry.TAKEN_BACK -> "Taken back (cheating)"
                    else -> null
                }
                hold?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Fc.Warning, modifier = Modifier.testTag("credit_hold")) }
            }
            Spacer(Modifier.width(Gap.Medium))
            Text(
                if (entry.isHours) Format.signedHours(entry.deltaMicro) else Format.signedCredits(entry.deltaMicro),
                style = MaterialTheme.typography.titleMedium.merge(Digits).copy(fontWeight = FontWeight.SemiBold),
                color = if (up) Fc.Success else Fc.Text,
                modifier = Modifier.testTag("credit_amount"),
            )
        }
    }
}

/** History > Everyone: one plain sentence ("Renter #9C2B rented a PC from Host #30BB for 2 hours.") and when. */
@Composable
private fun EveryoneRow(row: ActivityRow, role: Describe.Role, now: Long) {
    val refused = States.neverRan(row.state, row.endReason)
    FcCard(Modifier.semantics(mergeDescendants = true) {}.testTag("everyone_row")) {
        Row(verticalAlignment = Alignment.Top) {
            IconTile(kindIcon(row.kind), if (refused) Fc.Muted else Fc.AccentText, size = 36.dp)
            Spacer(Modifier.width(Gap.Medium))
            Column(Modifier.weight(1f)) {
                Text(
                    Describe.everyoneSentence(row, role),
                    style = MaterialTheme.typography.bodyLarge,
                    color = Fc.Text,
                    modifier = Modifier.testTag("everyone_sentence"),
                )
                (row.endedAt ?: row.startedAt)?.let {
                    Spacer(Modifier.height(2.dp))
                    Muted(Describe.everyoneTime(it, now), Modifier.testTag("everyone_time"), small = true)
                }
            }
        }
    }
}

/**
 * One rental: "Renter #9C2B is using Host #A7F3" now, or "Renter #9C2B used Host #A7F3" with how long and why it
 * ended; Bonus-hours requests read "asked to use". My rows say "You" or "your computer" and get a "You" badge.
 * [myDevices] are my computers' aliases (null while they are still loading: then my rows use the neutral
 * aliases too). [hoursUsed]: Bonus hours this rental of mine used, when known. People who chose a username
 * (hub v10) show it instead of their ID.
 */
@Composable
fun ActivityItem(
    row: ActivityRow,
    finished: Boolean,
    myDevices: Set<String>? = null,
    now: Long = System.currentTimeMillis(),
    hoursUsed: Double? = null,
    onReport: ((String) -> Unit)? = null,
) {
    val role = Describe.roleOf(row, myDevices)
    val renter = if (role == Describe.Role.RENTER) "You" else Format.renter(row.renter, row.renterName)
    val host = if (role == Describe.Role.HOST) "your computer (${Format.host(row.host)})" else Format.host(row.host, row.hostName)
    val waiting = States.isWaiting(row.state)
    val neverRan = States.neverRan(row.state, row.endReason)
    val verb = when {
        waiting || neverRan -> "asked to use"
        finished -> "used"
        role == Describe.Role.RENTER -> "are using"
        else -> "is using"
    }
    val title = "$renter $verb $host"
    val what = Describe.rentalWhat(row.kind, row.purpose, row.spec)
    val detail = when {
        waiting -> what + DOT + if (role == Describe.Role.HOST) "waiting for you to say yes or no" else "waiting for the host to say yes"
        neverRan -> what + DOT + Describe.whyEnded(row.state, row.endReason, role)
        finished -> what + DOT + Describe.duration(row.minutes) + DOT + Describe.whyEnded(row.state, row.endReason, role, priceAsked = row.priceOk == false)
        else -> what + DOT + "for " + Describe.duration(row.minutes)
    }
    val tile = when {
        waiting -> Fc.Warning
        neverRan || finished -> Fc.Muted
        else -> Fc.Success
    }
    FcCard(Modifier.testTag(if (finished) "history_row" else "renting_row")) {
        Row(verticalAlignment = Alignment.Top) {
            IconTile(kindIcon(row.kind), tile)
            Spacer(Modifier.width(Gap.Medium))
            // The words are one item for TalkBack; "Report" stays its own button.
            Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
                Row(verticalAlignment = Alignment.Top) {
                    Text(title, style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.weight(1f))
                    if (row.mine) {
                        Spacer(Modifier.width(Gap.Small))
                        Pill("You", Fc.Accent, Modifier.testTag("you_badge"))
                    }
                }
                Spacer(Modifier.height(Gap.Tiny))
                Text(
                    detail,
                    style = MaterialTheme.typography.bodyMedium,
                    color = when {
                        waiting -> Fc.Warning
                        neverRan -> Fc.Muted
                        else -> Fc.Text
                    },
                    modifier = Modifier.testTag("activity_detail"),
                )
                Describe.payLine(row.payWith, row.state, role, hoursUsed)?.let {
                    Spacer(Modifier.height(2.dp))
                    Muted(it, Modifier.testTag("pay_line"), small = true)
                }
                if (finished) row.endedAt?.let {
                    Spacer(Modifier.height(2.dp))
                    Muted("Ended " + Format.dayAndTime(it, now), small = true)
                }
            }
        }
        // "Report" only on my own rentals (the hub finds the other side; they never learn who reported them).
        if (onReport != null && row.mine && !waiting) row.rentalId?.let { id ->
            Row(Modifier.fillMaxWidth().padding(top = Gap.Tiny), horizontalArrangement = Arrangement.End) {
                QuietButton("Report", onClick = { onReport(id) }, icon = R.drawable.ic_flag, modifier = Modifier.testTag("report_user"))
            }
        }
    }
}
