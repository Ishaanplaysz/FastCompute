package com.fastcompute.app.data

import java.math.BigDecimal
import java.math.RoundingMode
import java.text.DecimalFormat
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs

/** Turns hub numbers into short, friendly text. Money is integer micro-credits (1 credit = 1,000,000). */
object Format {
    const val MICRO = 1_000_000L

    private fun decimal(locale: Locale, maxDecimals: Int, rounding: RoundingMode): DecimalFormat =
        (NumberFormat.getNumberInstance(locale) as DecimalFormat).apply {
            minimumFractionDigits = 0
            maximumFractionDigits = maxDecimals
            roundingMode = rounding
            isGroupingUsed = true
        }

    /** A balance: up to 2 decimals, never rounded up (you never see more than you have). */
    fun credits(micro: Long, locale: Locale = Locale.getDefault()): String =
        decimal(locale, 2, RoundingMode.DOWN).format(BigDecimal.valueOf(micro).movePointLeft(6))

    /** A change of credits: "+200", "-3.2"; tiny changes show as "< 0.01". */
    fun signedCredits(micro: Long, locale: Locale = Locale.getDefault()): String {
        if (micro != 0L && abs(micro) < 5_000) return "< " + decimal(locale, 2, RoundingMode.HALF_UP).format(BigDecimal("0.01"))
        val text = decimal(locale, 2, RoundingMode.HALF_UP).format(BigDecimal.valueOf(abs(micro)).movePointLeft(6))
        return (if (micro < 0) "-" else "+") + text
    }

    /** A price: up to 2 decimals; tiny non-zero prices show as "< 0.01". */
    fun price(micro: Long, locale: Locale = Locale.getDefault()): String {
        if (micro in 1 until 5_000) return "< " + decimal(locale, 2, RoundingMode.HALF_UP).format(BigDecimal("0.01"))
        return decimal(locale, 2, RoundingMode.HALF_UP).format(BigDecimal.valueOf(micro).movePointLeft(6))
    }

    fun number(value: Double, maxDecimals: Int = 2, locale: Locale = Locale.getDefault()): String =
        decimal(locale, maxDecimals, RoundingMode.HALF_UP).format(value)

    /** 0.5 -> "50%". */
    fun percent(fraction: Double, locale: Locale = Locale.getDefault()): String =
        number(fraction * 100.0, 1, locale) + "%"

    /** Bonus hours: up to 2 decimals, never rounded up (you never see more than you have): 2.5 -> "2.5". */
    fun hours(value: Double, locale: Locale = Locale.getDefault()): String =
        decimal(locale, 2, RoundingMode.DOWN).format(BigDecimal.valueOf(value))

    /** "1 Bonus hour", "2.5 Bonus hours", "0 Bonus hours". */
    fun bonusHours(value: Double, locale: Locale = Locale.getDefault()): String {
        val text = hours(value, locale)
        return text + if (text == "1") " Bonus hour" else " Bonus hours"
    }

    /** A change of Bonus hours, given in thousandths of an hour: -250 -> "-0.25 Bonus hours", 1000 -> "+1 Bonus hour". */
    fun signedHours(milli: Long, locale: Locale = Locale.getDefault()): String {
        if (milli != 0L && abs(milli) < 5) return "< " + decimal(locale, 2, RoundingMode.HALF_UP).format(BigDecimal("0.01")) + " Bonus hours"
        val text = decimal(locale, 2, RoundingMode.HALF_UP).format(BigDecimal.valueOf(abs(milli)).movePointLeft(3))
        return (if (milli < 0) "-" else "+") + text + if (text == "1") " Bonus hour" else " Bonus hours"
    }

    /** Time left to answer: "8 min left", "less than 1 min left", "time is up". */
    fun minutesLeft(ms: Long): String = when {
        ms <= 0 -> "time is up"
        ms < 60_000 -> "less than 1 min left"
        else -> "${ms / 60_000} min left"
    }

    /** 299_000 ms -> "4:59"; over an hour -> "1:02:03". Rounds up so it never shows 0:00 too early. */
    fun countdown(ms: Long): String {
        val total = ((ms + 999) / 1000).coerceAtLeast(0)
        val h = total / 3600
        val m = (total % 3600) / 60
        val s = total % 60
        return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s) else String.format(Locale.US, "%d:%02d", m, s)
    }

    /** "Today, 2:05 PM", "Yesterday, 9:12 AM" or "Dec 3, 2:05 PM". */
    fun dayAndTime(
        at: Long,
        now: Long = System.currentTimeMillis(),
        zone: ZoneId = ZoneId.systemDefault(),
        locale: Locale = Locale.getDefault(),
    ): String {
        val t = Instant.ofEpochMilli(at).atZone(zone)
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        val day = when (t.toLocalDate()) {
            today -> "Today"
            today.minusDays(1) -> "Yesterday"
            else -> DateTimeFormatter.ofPattern("MMM d", locale).format(t)
        }
        return "$day, ${time(at, zone)}"
    }

    /** "2:05 PM" on every phone, whatever its language or 24-hour setting (like the PC app). */
    fun time(at: Long, zone: ZoneId = ZoneId.systemDefault()): String =
        DateTimeFormatter.ofPattern("h:mm a", Locale.US).format(Instant.ofEpochMilli(at).atZone(zone))

    /** "Host #30BB", or the host's username when they chose to show one (hub v10). */
    fun host(alias: String?, name: String? = null): String =
        name?.trim()?.takeIf { it.isNotEmpty() } ?: if (alias.isNullOrBlank()) "Host" else "Host #$alias"

    /** "Renter #9C2B", or the renter's username when they chose to show one (hub v10). */
    fun renter(alias: String?, name: String? = null): String =
        name?.trim()?.takeIf { it.isNotEmpty() } ?: if (alias.isNullOrBlank()) "Renter" else "Renter #$alias"

    fun gb(value: Double): String = number(value, 1) + " GB"
}

/** Plain-language descriptions of hub data for the screens (simple words: an 8 year old should understand). */
object Describe {
    /** Which side of a rental I was on. */
    enum class Role { RENTER, HOST, OTHER }

    private fun gbText(v: Double) = Format.number(v, 1) + " GB"

    private fun coresText(v: Double) = Format.number(v, 1) + if (v == 1.0) " core" else " cores"

    /** What a market offer is, e.g. "CPU + RAM: 8 cores, 32 GB", "Memory: 16 GB", "GPU: RTX 4090". */
    fun whatItIs(offer: Offer): String {
        val a = offer.available
        val label = Kinds.shareLabel(offer.kind, offer.shareAs)
        val detail = when {
            offer.kind == Kinds.MINIPC && offer.shareAs == "ram" -> a["ram_gb"]?.let { gbText(it) }
            offer.kind == Kinds.MINIPC && offer.shareAs == "cpu" -> a["cores"]?.let { coresText(it) }
            offer.kind == Kinds.MINIPC -> listOfNotNull(a["cores"]?.let { coresText(it) }, a["ram_gb"]?.let { gbText(it) })
                .joinToString(", ").ifEmpty { null }
            offer.kind == Kinds.GPU -> offer.gpuName?.takeIf { it.isNotBlank() }?.removePrefix("NVIDIA ")?.removePrefix("GeForce ")
                ?: a["slots"]?.let { Format.number(it, 0) + if (it == 1.0) " slot" else " slots" }
            offer.kind == Kinds.STORAGE -> a["gb"]?.let { gbText(it) }
            else -> null
        }
        return if (detail == null) label else "$label: $detail"
    }

    private fun perHour(kind: String, prices: Map<String, Double>): Long? = when (kind) {
        Kinds.MINIPC -> prices["cpu_core_h"]?.let { core ->
            (core + (prices["ram_gb_h"] ?: 0.0) + (prices["disk_gb_day"] ?: 0.0) / 24).toLong()
        }
        Kinds.GPU -> prices["gpu_min"]?.let { (it * 60).toLong() }
        else -> null
    }

    /** The v10+ per-GB price; old offers may only have the equivalent daily price. */
    fun storagePerGbMicro(prices: Map<String, Double>): Long? =
        prices["gb"]?.toLong() ?: prices["gb_day"]?.let { (it * 10).toLong() }

    fun price(offer: Offer, hubVersion: Int? = null): String? {
        if (offer.kind == Kinds.STORAGE) {
            if (hubVersion == null) return "Check the storage price and renewal terms on your PC"
            if (hubVersion < 10) return offer.prices["gb_day"]?.let { "${Format.price(it.toLong())} credits per GB per day" }
            val price = storagePerGbMicro(offer.prices) ?: return null
            val period = if (hubVersion >= 15) "now and every 30 days" else "(paid once)"
            return "${Format.price(price)} credits per GB per copy $period"
        }
        val hourly = offer.estPerHour ?: perHour(offer.kind, offer.prices) ?: return null
        val from = if (offer.kind == Kinds.MINIPC) "from " else ""
        return "$from${Format.price(hourly)} credits per hour"
    }

    /** What a rental uses, e.g. "CPU + RAM, 4 cores, 8 GB" or "Memory, 8 GB". */
    fun rentalWhat(kind: String?, purpose: String?, spec: Map<String, Double>?): String {
        val s = spec.orEmpty()
        return when {
            kind == Kinds.MINIPC && purpose == "ram" -> "Memory" + (s["ram_gb"]?.let { ", " + gbText(it) } ?: "")
            kind == Kinds.MINIPC && purpose == "cpu" -> "CPU" + (s["cores"]?.let { ", " + coresText(it) } ?: "")
            kind == Kinds.MINIPC -> (listOf("CPU + RAM") + listOfNotNull(s["cores"]?.let { coresText(it) }, s["ram_gb"]?.let { gbText(it) }))
                .joinToString(", ")
            kind == Kinds.STORAGE -> "Storage" + (s["gb"]?.let { " " + gbText(it) } ?: "")
            else -> Kinds.label(kind)
        }
    }

    /** Amounts only, e.g. "4 cores, 8 GB RAM, 50 GB disk", "1 GPU slot" or "500 GB". Null when there is nothing to say. */
    fun amounts(spec: Map<String, Double>?): String? {
        val s = spec.orEmpty()
        return listOfNotNull(
            s["cores"]?.let { coresText(it) },
            s["ram_gb"]?.let { gbText(it) + " RAM" },
            s["disk_gb"]?.takeIf { it > 0 }?.let { gbText(it) + " disk" },
            s["gb"]?.let { gbText(it) },
            s["slots"]?.let { Format.number(it, 0) + if (it == 1.0) " GPU slot" else " GPU slots" },
        ).joinToString(", ").ifEmpty { null }
    }

    /** 25 -> "25 min", 130 -> "2 h 10 min", 1500 -> "1 day 1 h". */
    fun duration(minutes: Long?): String {
        val m = (minutes ?: 0).coerceAtLeast(0)
        return when {
            m < 60 -> "$m min"
            m < 24 * 60 -> if (m % 60 == 0L) "${m / 60} h" else "${m / 60} h ${m % 60} min"
            else -> {
                val days = m / (24 * 60)
                val hours = (m % (24 * 60)) / 60
                (if (days == 1L) "1 day" else "$days days") + if (hours > 0) " $hours h" else ""
            }
        }
    }

    /**
     * A rental that is running now (or waiting for the host's yes). [payWith]: while a rental paid with credits moves, a
     * new host that costs over 25% more needs a yes first, and only the Windows app can ask for it.
     */
    fun rentalState(state: String?, payWith: String? = null): String = when (state) {
        "requested" -> "Waiting for the host to say yes"
        "denied" -> "The host said no"
        "starting" -> "Starting"
        "active" -> "Running"
        "failover" -> "Moving to another host..." +
            if (Pay.isCredits(payWith)) " If it costs over 25% more, the Windows app asks you first." else ""
        "ended" -> "Finished"
        "out_of_credit" -> "Stopped: not enough credits"
        else -> "Finished"
    }

    /** The next PC costs more, so the hub waits for my yes ([RentingItem.priceOk]). Only the Windows app can say yes. */
    fun priceQuestion(beforeMicro: Long?, afterMicro: Long?): String =
        "Your host left and the next PC costs more" +
            (if (beforeMicro != null && afterMicro != null) ": ${Format.price(afterMicro)} credits per hour instead of ${Format.price(beforeMicro)}" else "") +
            ". Say yes or no in the Windows app. You pay nothing until you say yes."

    /** Why a rental ended, in plain words, from my side of it. [priceAsked]: it still waited for my yes to a higher price. */
    fun whyEnded(state: String?, reason: String?, role: Role = Role.OTHER, priceAsked: Boolean = false): String = when (reason) {
        "renter_stopped", "renter_ended", "stopped" -> if (role == Role.RENTER) "you stopped it" else "the renter stopped it"
        "stop_timer" -> if (role == Role.RENTER) "your stop timer ended it" else "the renter's stop timer ended it"
        "host_stopped" -> if (role == Role.HOST) "you stopped sharing" else "the host stopped sharing"
        "host_lost" -> if (role == Role.HOST) "your computer went offline" else "the host went offline"
        "host_moved" -> if (role == Role.HOST) "you left; it moved to another host" else "the host left; it moved to another host"
        "host_left" -> when (role) {
            Role.HOST -> "you stopped sharing (you told them before)"
            Role.RENTER -> "the host stopped sharing (they told you before)"
            else -> "the host stopped sharing (they told the renter before)"
        }
        "out_of_credit" -> outOfCredit(role)
        "cash_removed" -> "stopped when Cash credits were removed"
        "host_denied" -> if (role == Role.HOST) "you said no" else "the host said no"
        "request_expired" -> if (role == Role.HOST) "you did not answer in time" else "the host did not answer in time"
        "renter_canceled", "renter_cancelled" -> if (role == Role.RENTER) "you canceled it" else "the renter canceled it"
        "request_unavailable" -> "it was no longer possible"
        "computer_stopped" -> "the computer it belonged to stopped"
        "wallet_limit" -> if (role == Role.RENTER) "you reached your Wallet limit" else "the renter reached a spending limit"
        "computer_limit" -> if (role == Role.RENTER) "you reached this computer's limit" else "the renter reached a spending limit"
        "storage_unpaid" -> (if (role == Role.RENTER) "you" else "the renter") + " did not have enough credits for the next 30 days"
        "storage_wallet_limit" -> (if (role == Role.RENTER) "your" else "the renter's") + " Wallet limit was too low for the next 30 days"
        "never_ready" ->
            if (priceAsked && role == Role.RENTER) "you did not answer the price question in 45 minutes" else "the PC was not ready after 45 minutes"
        "renter_gone" -> if (role == Role.RENTER) "your computer went offline" else "the renter went offline"
        "gpu_not_confirmed" -> (if (role == Role.RENTER) "your" else "the renter's") + " computer did not confirm the time used"
        "gpu_upgraded" -> if (role == Role.RENTER) "you got a better graphics card" else "the renter got a better graphics card"
        "moderator_stopped" -> "a moderator stopped it"
        "account_banned" -> "one of the accounts was blocked"
        "account_deleted" -> "one of the accounts was deleted"
        null, "" -> when (state) {
            "out_of_credit" -> outOfCredit(role)
            "denied" -> if (role == Role.HOST) "you said no" else "the host said no"
            else -> "it ended"
        }
        else -> "it ended"
    }

    private fun outOfCredit(role: Role) = if (role == Role.RENTER) "you ran out of credits" else "the renter ran out of credits"

    /**
     * How one of my rentals is paid, or null for nothing to say: "Paid with Bonus hours · 0.42 hours used",
     * "Paid with Bonus hours · you get Trust Score" (host), "Pays with Bonus hours" (still waiting).
     */
    fun payLine(payWith: String?, state: String?, role: Role, hoursUsed: Double?): String? {
        if (!Pay.isCashHours(payWith) || role == Role.OTHER) return null
        if (States.isWaiting(state)) return "Pays with Bonus hours"
        if (state == States.DENIED) return null
        if (role == Role.HOST) return "Paid with Bonus hours · you get Trust Score"
        val used = hoursUsed?.takeIf { it > 0 }?.let { Format.number(it, 2) }?.let { " · " + it + if (it == "1") " hour used" else " hours used" }
        return "Paid with Bonus hours" + (used ?: "")
    }

    /**
     * The host gave notice (quit_at): "Host #A7F3 is leaving at 2:30 PM." Only a whole mini-PC moves by itself ([moves]),
     * and only if the hub finds a free PC; that PC's own price counts then ([payWith]: Bonus hours have no price).
     * Anything else just stops then.
     */
    fun quitNotice(host: String?, quitAt: Long, role: Role, moves: Boolean = true, zone: java.time.ZoneId = java.time.ZoneId.systemDefault(), hostName: String? = null, payWith: String? = null): String {
        val time = Format.time(quitAt, zone)
        return when {
            role == Role.HOST && moves -> "You are leaving at $time. Their PC moves to another host by itself if one is free."
            role == Role.HOST -> "You are leaving at $time. The renter was told."
            moves -> "${Format.host(host, hostName)} is leaving at $time. Your PC moves to another host by itself if one is free." +
                if (Pay.isCredits(payWith)) " Then that PC's own price counts." else ""
            else -> "${Format.host(host, hostName)} is leaving at $time. Save your work before then."
        }
    }

    /** True for a whole mini-PC: the hub moves those to another host when their host leaves. */
    fun movesWhenHostLeaves(kind: String?, purpose: String?): Boolean =
        kind == Kinds.MINIPC && (purpose == null || purpose == Kinds.MINIPC)

    /** Which side of [row] I was on ([myDevices]: my computers' IDs; null while they load = neutral words). */
    fun roleOf(row: ActivityRow, myDevices: Set<String>?): Role = when {
        !row.mine || myDevices == null -> Role.OTHER
        row.host != null && row.host in myDevices -> Role.HOST
        else -> Role.RENTER
    }

    /** History > Everyone: which day a row belongs to. */
    enum class Day(val label: String, val tag: String) { TODAY("Today", "today"), YESTERDAY("Yesterday", "yesterday"), EARLIER("Earlier", "earlier") }

    fun dayOf(at: Long?, now: Long, zone: java.time.ZoneId = java.time.ZoneId.systemDefault()): Day {
        if (at == null) return Day.EARLIER
        val day = java.time.Instant.ofEpochMilli(at).atZone(zone).toLocalDate()
        val today = java.time.Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        return when (day) {
            today -> Day.TODAY
            today.minusDays(1) -> Day.YESTERDAY
            else -> if (day.isAfter(today)) Day.TODAY else Day.EARLIER
        }
    }

    /** Rows grouped Today / Yesterday / Earlier, in the order they came (newest first). */
    fun byDay(rows: List<ActivityRow>, now: Long, zone: java.time.ZoneId = java.time.ZoneId.systemDefault()): List<Pair<Day, List<ActivityRow>>> {
        val groups = rows.groupBy { dayOf(it.endedAt ?: it.startedAt, now, zone) }
        return Day.entries.mapNotNull { d -> groups[d]?.let { d to it } }
    }

    /** When, for the Everyone list: "2:05 PM" today and yesterday (the heading says the day), else "Dec 3". */
    fun everyoneTime(at: Long, now: Long, zone: java.time.ZoneId = java.time.ZoneId.systemDefault(), locale: java.util.Locale = java.util.Locale.getDefault()): String =
        if (dayOf(at, now, zone) == Day.EARLIER) java.time.format.DateTimeFormatter.ofPattern("MMM d", locale).format(java.time.Instant.ofEpochMilli(at).atZone(zone))
        else Format.time(at, zone)

    /** "for 25 minutes", "for about 2 hours", "for 3 days" (simple, rounded words). */
    fun forHowLong(minutes: Long): String {
        val m = minutes.coerceAtLeast(0)
        fun plural(n: Long, unit: String) = "$n $unit" + if (n == 1L) "" else "s"
        return when {
            m == 0L -> "for less than a minute"
            m < 120 -> "for " + plural(m, "minute")
            m < 48 * 60 -> (if (m % 60 == 0L) "for " else "for about ") + plural((m + 30) / 60, "hour")
            else -> (if (m % (24 * 60) == 0L) "for " else "for about ") + plural((m + 12 * 60) / (24 * 60), "day")
        }
    }

    /** What was rented, in a few plain words: "a PC", "a graphics card", "50 GB of storage", "8 GB of memory". */
    private fun thing(kind: String?, purpose: String?, spec: Map<String, Double>?): String {
        val s = spec.orEmpty()
        return when {
            kind == Kinds.MINIPC && purpose == "ram" -> s["ram_gb"]?.let { gbText(it) + " of memory" } ?: "memory"
            kind == Kinds.MINIPC && purpose == "cpu" -> s["cores"]?.let { Format.number(it, 1) + if (it == 1.0) " CPU core" else " CPU cores" } ?: "CPU cores"
            kind == Kinds.MINIPC -> "a PC"
            kind == Kinds.GPU -> "a graphics card"
            kind == Kinds.STORAGE -> s["gb"]?.let { gbText(it) + " of storage" } ?: "storage"
            else -> "a computer"
        }
    }

    /**
     * History > Everyone: one plain sentence per rental, with IDs (or usernames people chose to show):
     * "Renter #9C2B rented a PC from Host #30BB for 2 hours." My side reads "You" / "you".
     */
    fun everyoneSentence(row: ActivityRow, role: Role = Role.OTHER): String {
        val renter = if (role == Role.RENTER) "You" else Format.renter(row.renter, row.renterName)
        val host = if (role == Role.HOST) "you" else Format.host(row.host, row.hostName)
        val what = thing(row.kind, row.purpose, row.spec)
        val asked = "$renter asked $host for $what"
        val reason = row.endReason ?: if (row.state == States.DENIED) "host_denied" else null
        return when {
            States.isWaiting(row.state) -> "$asked. Waiting for an answer."
            reason == "host_denied" -> "$asked, but " + (if (role == Role.HOST) "you said no." else "the host said no.")
            reason == "request_expired" -> "$asked, but " + (if (role == Role.HOST) "you did not answer in time." else "got no answer.")
            reason == "renter_canceled" || reason == "renter_cancelled" -> "$asked, then canceled."
            States.neverRan(row.state, reason) -> "$asked, but it was no longer possible."
            row.minutes == null -> "$renter rented $what from $host."
            else -> "$renter rented $what from $host ${forHowLong(row.minutes)}."
        }
    }

    /** Why my Trust Score changed, in plain words. [text]: the hub's own words, for reasons this app does not know yet. */
    fun trustReason(reason: String?, delta: Long, text: String? = null): String = when (reason) {
        "stayed_online" -> "Shared until the renter was done"
        "served_cash_hours" -> "Shared with Bonus hours"
        "finished_job" -> "Finished a rental"
        "stopped_early" -> "Stopped sharing early"
        "went_offline" -> "Went offline while sharing"
        "left_with_short_notice" -> "Stopped sharing with short notice"
        "quit_without_notice" -> "Stopped sharing without notice"
        "left_backup" -> "Left a backup job"
        "left_backup_again" -> "Left backup jobs again and again"
        else -> text?.takeIf { it.isNotBlank() } ?: if (delta >= 0) "Trust Score went up" else "Trust Score went down"
    }

    /** A credit or Bonus-hours change in plain words: "Welcome gift", "Watched an ad", "Backup bonus"... */
    fun ledgerTitle(entry: LedgerEntry, info: RentalInfo?): String = when (entry.reason) {
        "signup_bonus" -> "Welcome gift"
        "ad_reward" -> "Watched an ad"
        "backup_bonus" -> "Backup bonus"
        "rent" -> when {
            info == null -> if (entry.isHours) "Rented with Bonus hours" else "Paid for renting"
            info.kind == Kinds.MINIPC && info.purpose == "ram" -> "Rented memory"
            info.kind == Kinds.MINIPC && info.purpose == "cpu" -> "Rented CPU cores"
            info.kind == Kinds.MINIPC -> "Rented a computer"
            info.kind == Kinds.GPU -> "Rented a GPU"
            info.kind == Kinds.STORAGE -> "Rented storage"
            else -> "Paid for renting"
        }
        "earn" -> "Earned from sharing"
        "earn_backup" -> "Earned as a backup computer"
        "taken_back" -> "Taken back (cheating)"
        "refund" -> "Money back"
        "mod_added" -> "A moderator gave you credits"
        "mod_removed" -> "A moderator took credits"
        else -> when {
            entry.isHours -> if (entry.deltaMicro >= 0) "Bonus hours added" else "Bonus hours used"
            entry.deltaMicro >= 0 -> "Credits added"
            else -> "Credits used"
        }
    }
}
