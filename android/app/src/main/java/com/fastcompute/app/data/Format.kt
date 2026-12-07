package com.fastcompute.app.data

import java.math.BigDecimal
import java.math.RoundingMode
import java.text.DecimalFormat
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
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

    /** A clock time in local 24-hour time: "14:30". */
    fun clock(at: Long, zone: ZoneId = ZoneId.systemDefault()): String =
        DateTimeFormatter.ofPattern("HH:mm", Locale.US).format(Instant.ofEpochMilli(at).atZone(zone))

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
        val time = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(t)
        val day = when (t.toLocalDate()) {
            today -> "Today"
            today.minusDays(1) -> "Yesterday"
            else -> DateTimeFormatter.ofPattern("MMM d", locale).format(t)
        }
        return "$day, $time"
    }

    /** "2:05 PM" (for "Updated 2:05 PM"). */
    fun time(at: Long, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String =
        DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(Instant.ofEpochMilli(at).atZone(zone))

    fun host(alias: String?): String = if (alias.isNullOrBlank()) "Host" else "Host #$alias"

    fun renter(alias: String?): String = if (alias.isNullOrBlank()) "Renter" else "Renter #$alias"

    fun gb(value: Double): String = number(value, 1) + " GB"
}

/** Plain-language descriptions of hub data for the screens (simple words: an 8 year old should understand). */
object Describe {
    /** Which side of a rental I was on. */
    enum class Role { RENTER, HOST, OTHER }

    private fun gbText(v: Double) = Format.number(v, 1) + " GB"

    private fun coresText(v: Double) = Format.number(v, 1) + if (v == 1.0) " core" else " cores"

    /** What a market offer is, e.g. "CPU + RAM: 8 cores, 32 GB", "RAM part: 16 GB", "GPU: RTX 4090". */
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

    /** The price in credits, e.g. "from 1.5 credits per hour" or "0.2 credits per GB per day". */
    fun price(offer: Offer): String? {
        if (offer.kind == Kinds.STORAGE) {
            offer.prices["gb_day"]?.let { return "${Format.price(it.toLong())} credits per GB per day" }
        }
        val hourly = offer.estPerHour ?: perHour(offer.kind, offer.prices) ?: return null
        val from = if (offer.kind == Kinds.MINIPC) "from " else ""
        return "$from${Format.price(hourly)} credits per hour"
    }

    /** What a rental uses, e.g. "CPU + RAM, 4 cores, 8 GB" or "RAM part 8 GB". */
    fun rentalWhat(kind: String?, purpose: String?, spec: Map<String, Double>?): String {
        val s = spec.orEmpty()
        return when {
            kind == Kinds.MINIPC && purpose == "ram" -> "RAM part" + (s["ram_gb"]?.let { " " + gbText(it) } ?: "")
            kind == Kinds.MINIPC && purpose == "cpu" -> "CPU part" + (s["cores"]?.let { " " + coresText(it) } ?: "")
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

    /** A rental that is running now (or waiting for the host's yes). */
    fun rentalState(state: String?): String = when (state) {
        "requested" -> "Waiting for the host to say yes"
        "denied" -> "The host said no"
        "starting" -> "Starting"
        "active" -> "Running"
        "failover" -> "Moving to another host..."
        "ended" -> "Finished"
        "out_of_credit" -> "Stopped: not enough credits"
        else -> "Finished"
    }

    /** Why a rental ended, in plain words, from my side of it. */
    fun whyEnded(state: String?, reason: String?, role: Role = Role.OTHER): String = when (reason) {
        "renter_stopped", "renter_ended", "stopped" -> if (role == Role.RENTER) "you stopped it" else "the renter stopped it"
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
     * The host gave notice (quit_at): "Host #A7F3 is leaving at 14:30. Your PC will move to another host by itself."
     * When I am the host: "You are leaving at 14:30. Their PC will move to another host by itself."
     * Only a whole mini-PC moves by itself ([moves]); anything else just stops then.
     */
    fun quitNotice(host: String?, quitAt: Long, role: Role, moves: Boolean = true, zone: java.time.ZoneId = java.time.ZoneId.systemDefault()): String {
        val time = Format.clock(quitAt, zone)
        return when {
            role == Role.HOST && moves -> "You are leaving at $time. Their PC will move to another host by itself."
            role == Role.HOST -> "You are leaving at $time. The renter was told."
            moves -> "${Format.host(host)} is leaving at $time. Your PC will move to another host by itself."
            else -> "${Format.host(host)} is leaving at $time. Save your work before then."
        }
    }

    /** True for a whole mini-PC: the hub moves those to another host when their host leaves. */
    fun movesWhenHostLeaves(kind: String?, purpose: String?): Boolean =
        kind == Kinds.MINIPC && (purpose == null || purpose == Kinds.MINIPC)

    /** Why my Trust Score changed, in plain words. */
    fun trustReason(reason: String?, delta: Long): String = when (reason) {
        "stayed_online" -> "Shared until the renter was done"
        "served_cash_hours" -> "Shared with Bonus hours"
        "finished_job" -> "Finished a rental"
        "stopped_early" -> "Stopped sharing early"
        "went_offline" -> "Went offline while sharing"
        "left_with_short_notice" -> "Stopped sharing with short notice"
        "quit_without_notice" -> "Stopped sharing without notice"
        else -> if (delta >= 0) "Trust Score went up" else "Trust Score went down"
    }

    /** A credit or Bonus-hours change in plain words: "Welcome gift", "Watched an ad", "Backup bonus"... */
    fun ledgerTitle(entry: LedgerEntry, info: RentalInfo?): String = when (entry.reason) {
        "signup_bonus" -> "Welcome gift"
        "ad_reward" -> "Watched an ad"
        "backup_bonus" -> "Backup bonus"
        "rent" -> when {
            info == null -> if (entry.isHours) "Rented with Bonus hours" else "Paid for renting"
            info.kind == Kinds.MINIPC && info.purpose == "ram" -> "Rented a RAM part"
            info.kind == Kinds.MINIPC && info.purpose == "cpu" -> "Rented a CPU part"
            info.kind == Kinds.MINIPC -> "Rented a computer"
            info.kind == Kinds.GPU -> "Rented a GPU"
            info.kind == Kinds.STORAGE -> "Rented storage"
            else -> "Paid for renting"
        }
        "earn" -> "Earned from sharing"
        "earn_backup" -> "Earned as a backup computer"
        else -> when {
            entry.isHours -> if (entry.deltaMicro >= 0) "Bonus hours added" else "Bonus hours used"
            entry.deltaMicro >= 0 -> "Credits added"
            else -> "Credits used"
        }
    }
}
