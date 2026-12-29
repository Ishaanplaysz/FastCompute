package com.fastcompute.app.data

import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.OffsetDateTime

// What the hub sends. Every field is optional: an older hub may not send it, and the app then hides it.
// Money is Platform credits. Bonus hours (the hub calls them cash_hours) are free hours earned by sharing
// (1 per 500 credits earned, and backup computers earn up to +0.25 per full hour on standby).
// Hubs before v4 also had Cash credits ("cash"): those rows are skipped here.

object Kinds {
    const val MINIPC = "minipc"
    const val GPU = "gpu"
    const val STORAGE = "storage"
    val ALL = listOf(MINIPC, GPU, STORAGE)

    /** Not a kind of offer: the Trust Score earned as a renter (profile.trust_by_kind.renter). */
    const val RENTER = "renter"

    fun label(kind: String?): String = when (kind) {
        MINIPC -> "CPU + RAM"
        GPU -> "GPU"
        STORAGE -> "Storage"
        RENTER -> "Renting"
        null -> "Unknown"
        else -> kind
    }

    /** A share is the whole PC ("pc", hubs before v3 send nothing); older PC apps could also share only memory or CPU. */
    fun shareLabel(kind: String?, shareAs: String?): String = when (shareAs) {
        "ram" -> "Memory"
        "cpu" -> "CPU cores"
        "gpu" -> "GPU"
        "storage" -> "Storage"
        else -> label(kind)
    }

    /** Whole-PC shares (shown everywhere); the rest are leftovers of older PC apps. */
    fun isWholeShare(shareAs: String?): Boolean = shareAs == null || shareAs == "pc"

    /** What a rental was for: a whole PC, or (older PC apps) only memory or CPU cores. */
    fun purposeLabel(kind: String?, purpose: String?): String = when {
        kind == MINIPC && purpose == "ram" -> "Memory"
        kind == MINIPC && purpose == "cpu" -> "CPU cores"
        else -> label(kind)
    }
}

/** "Show a username instead of my ID" (hub v10): 3-20 letters, numbers or _. */
object PublicName {
    private val OK = Regex("^[A-Za-z0-9_]{3,20}$")

    /** Null when [name] can be sent to the hub, else what to change in simple words. */
    fun problem(name: String): String? = when {
        name.length < 3 -> "Use at least 3 letters or numbers."
        name.length > 20 -> "Use 20 letters or numbers at most."
        !OK.matches(name) -> "Use only letters, numbers or _ (no spaces)."
        else -> null
    }
}

/**
 * Rental states. "requested" = asked with Bonus hours, waiting for the host's yes (10 minutes);
 * "denied" = the host said no or did not answer in time.
 */
object States {
    val LIVE = setOf("starting", "active", "failover")
    const val REQUESTED = "requested"
    const val DENIED = "denied"
    private val NEVER_RAN_REASONS = setOf("host_denied", "request_expired", "renter_canceled", "renter_cancelled", "request_unavailable")

    fun isLive(state: String?) = state in LIVE

    fun isWaiting(state: String?) = state == REQUESTED

    /** Asked with Bonus hours but it never ran: the host said no, did not answer, or the renter canceled. */
    fun neverRan(state: String?, endReason: String?) = state == DENIED || endReason in NEVER_RAN_REASONS
}

/**
 * How a rental is paid. "cash_hours" is the hub's name for Bonus hours. Hubs before v4 also had "cash"
 * (Cash credits): the phone shows no amount for those.
 */
object Pay {
    const val CREDITS = "platform"
    const val CASH_HOURS = "cash_hours"

    fun isCashHours(payWith: String?) = payWith == CASH_HOURS

    fun isCredits(payWith: String?) = payWith == null || payWith == CREDITS
}

data class Profile(
    val id: String?,
    val name: String?,
    val email: String?,
    val avatarUrl: String?,
    val alias: String?,
    val creditsMicro: Long?,
    val earnedMicro: Long?,
    val spentMicro: Long?,
    val earnedTodayMicro: Long?,
    val trust: Long?,
    val trustByKind: Map<String, Long>,
    /** When the next ad may be watched (ms since 1970), or null = now. */
    val nextAdAt: Long?,
    val adRewardMicro: Long?,
    /** The hub's share of Platform credits when someone rents (0.5 = the host gets 50%). */
    val platformFee: Double?,
    /** Free Bonus hours to rent with (hub: cash_hours). Null on hubs without them. */
    val cashHours: Double?,
    /** Credits earned toward the next Bonus hour, and how many make one (micro-credits). */
    val cashProgressMicro: Long?,
    val cashHourMicro: Long?,
    /** The Terms version this person agreed to (null = not yet), when, and who agreed ("adult" | "minor_with_parent"). */
    val termsVersion: String? = null,
    val termsAcceptedAt: Long? = null,
    val ageGroup: String? = null,
    /** False on hubs from before the Terms (they never ask for an agreement). */
    val hasTermsFields: Boolean = false,
    /** Where this person stands with ads (hub v9 and newer; null before). */
    val ad: AdState? = null,
    /** The username others see instead of my ID (hub v10), or null: they see the ID. */
    val publicName: String? = null,
    /** False on hubs before v10 (no usernames there). */
    val hasPublicName: Boolean = false,
    /** Hub v14: credits earned by sharing that are on hold (new accounts get them 24 hours later), and when they count. */
    val heldMicro: Long? = null,
    val heldNextAt: Long? = null,
    val heldUntil: Long? = null,
    /** Whether the welcome gift arrived. A shared connection can delay it without using up the device's gift. */
    val giftGiven: Boolean? = null,
    val giftNote: String? = null,
    /** Hub v14: when credits were taken back for cheating (the one warning before a ban), or null. */
    val cheatWarnedAt: Long? = null,
    /** What this person may do as a moderator (["owner"] for the owner). Empty for everyone else and on older hubs. */
    val modPermissions: List<String> = emptyList(),
) {
    companion object {
        const val GIFT_PC_USED = "pc_used"
        const val GIFT_REJOINED = "rejoined"
        const val GIFT_IP_USED = "ip_used"

        fun parse(o: JSONObject): Profile {
            val trustByKind = LinkedHashMap<String, Long>()
            o.obj("trust_by_kind")?.let { t -> for (k in Kinds.ALL + Kinds.RENTER) t.long(k)?.let { trustByKind[k] = it } }
            return Profile(
                id = o.str("id"),
                name = o.str("name"),
                email = o.str("email"),
                avatarUrl = o.str("avatar_url"),
                alias = o.str("alias"),
                creditsMicro = o.long("credits_micro"),
                earnedMicro = o.long("earned_micro"),
                spentMicro = o.long("spent_micro"),
                earnedTodayMicro = o.long("earned_today_micro"),
                trust = o.long("trust"),
                trustByKind = trustByKind,
                nextAdAt = Times.parse(o.str("next_ad_at")),
                adRewardMicro = o.long("ad_reward_micro"),
                platformFee = o.obj("fees")?.double("platform"),
                cashHours = o.double("cash_hours"),
                cashProgressMicro = o.long("cash_progress_micro"),
                cashHourMicro = o.long("cash_hour_micro"),
                termsVersion = o.str("terms_version"),
                termsAcceptedAt = Times.parse(o.str("terms_accepted_at")),
                ageGroup = o.str("age_group"),
                hasTermsFields = o.has("terms_version"),
                ad = AdState.parse(o.obj("ad")),
                publicName = o.str("public_name")?.takeIf { it.isNotBlank() },
                hasPublicName = o.has("public_name"),
                heldMicro = o.long("held_micro"),
                heldNextAt = Times.parse(o.str("held_next_at")),
                heldUntil = Times.parse(o.str("held_until")),
                giftGiven = o.obj("gift")?.bool("given"),
                giftNote = o.obj("gift")?.str("note"),
                cheatWarnedAt = Times.parse(o.str("cheat_warned_at")),
                modPermissions = o.arr("mod_permissions")?.let { list -> (0 until list.length()).mapNotNull { list.opt(it) as? String } }.orEmpty(),
            )
        }
    }
}

data class Offer(
    val offerId: String,
    val kind: String,
    /** "pc" (whole PC). Older PC apps could also share only "ram" | "cpu" | "gpu" | "storage". Null on older hubs. */
    val shareAs: String?,
    val host: String?,
    val online: Boolean?,
    val available: Map<String, Double>,
    /** Prices in micro-credits per unit: {cpu_core_h, ram_gb_h, disk_gb_day} | {gb} (30 days on hub v15+) | {gpu_min}. */
    val prices: Map<String, Double>,
    /** Micro-credits per hour for the smallest rental (minipc) or the whole offer. */
    val estPerHour: Long?,
    val gpuName: String?,
    /** The host's Trust Score for this kind of resource. */
    val trust: Long?,
    /** People may pay with Bonus hours (the host says yes first). */
    val acceptCashHours: Boolean? = null,
    /** The host's username (hub v10), or null: show the ID. */
    val hostName: String? = null,
) {
    companion object {
        /** Null for rows the phone can't show, e.g. Cash-only offers on hubs before v4 (their prices are null). */
        fun parse(o: JSONObject, fallbackKind: String): Offer? {
            val id = o.str("offer_id") ?: o.str("id") ?: return null
            if (o.str("accepts") == "cash" || (o.str("accepts") == null && o.str("currency") == "cash")) return null
            val prices = numbers(o.obj("prices")) ?: return null
            return Offer(
                offerId = id,
                kind = o.str("kind") ?: fallbackKind,
                shareAs = o.str("share_as"),
                host = label(o, "host"),
                online = o.bool("online"),
                available = numbers(o.obj("available")) ?: emptyMap(),
                prices = prices,
                estPerHour = o.long("est_per_hour"),
                gpuName = o.str("gpu_name"),
                trust = o.long("trust"),
                acceptCashHours = o.bool("accept_cash_hours"),
                hostName = name(o, "host_name"),
            )
        }

        fun parseList(value: Any?, kind: String): List<Offer> =
            (value as? JSONArray)?.objects()?.mapNotNull { parse(it, kind) } ?: emptyList()
    }
}

/** One rental in market_activity: who rents what from whom (aliases only). */
data class ActivityRow(
    /** Only set when the row is mine. */
    val rentalId: String?,
    val kind: String?,
    val purpose: String?,
    val host: String?,
    val renter: String?,
    val state: String?,
    val spec: Map<String, Double>?,
    val startedAt: Long?,
    val endedAt: Long?,
    val minutes: Long?,
    val endReason: String?,
    val mine: Boolean,
    /** "platform" (credits) or "cash_hours". */
    val payWith: String? = null,
    /** Usernames (hub v10), or null: show the IDs. */
    val hostName: String? = null,
    val renterName: String? = null,
    /** False on a rental of mine that waits, or ended while waiting, for my yes to a higher price. */
    val priceOk: Boolean? = null,
) {
    companion object {
        fun parse(o: JSONObject) = ActivityRow(
            rentalId = o.str("rental_id"),
            kind = o.str("kind"),
            purpose = o.str("purpose"),
            host = label(o, "host"),
            renter = label(o, "renter"),
            state = o.str("state"),
            spec = numbers(o.obj("spec")),
            startedAt = Times.parse(o.str("started_at")),
            endedAt = Times.parse(o.str("ended_at")),
            minutes = o.long("minutes"),
            endReason = o.str("end_reason"),
            mine = o.bool("mine") == true,
            payWith = o.str("pay_with"),
            hostName = name(o, "host_name"),
            renterName = name(o, "renter_name"),
            priceOk = o.bool("price_ok"),
        )
    }
}

data class MarketActivity(val now: Long?, val renting: List<ActivityRow>, val history: List<ActivityRow>) {
    companion object {
        fun parse(o: JSONObject): MarketActivity {
            fun rows(key: String) = o.arr(key)?.objects()?.map { ActivityRow.parse(it) }.orEmpty()
            return MarketActivity(Times.parse(o.str("now")), rows("renting"), rows("history"))
        }
    }
}

/** One change of my credits or my Bonus hours (list_ledger). */
data class LedgerEntry(
    /** Micro-credits, or thousandths of an hour when [isHours]. */
    val deltaMicro: Long,
    val reason: String?,
    val rentalId: String?,
    val at: Long?,
    val currency: String = Pay.CREDITS,
    /** Hub v14: [HELD] (earned by a new account, counts at [holdUntil]), "released" (counted), [TAKEN_BACK] or null. */
    val hold: String? = null,
    val holdUntil: Long? = null,
) {
    val isHours: Boolean get() = currency == Pay.CASH_HOURS

    companion object {
        const val HELD = "held"
        const val TAKEN_BACK = "taken_back"

        /** Credits and Bonus hours. Hubs before v4 also had Cash credits ("cash"): those rows are skipped. */
        fun parseList(value: Any?): List<LedgerEntry> = (value as? JSONArray)?.objects()?.mapNotNull { o ->
            val currency = o.str("currency") ?: Pay.CREDITS
            if (currency != Pay.CREDITS && currency != Pay.CASH_HOURS) return@mapNotNull null
            val delta = o.long("delta_micro") ?: return@mapNotNull null
            LedgerEntry(
                delta, o.str("reason"), o.str("rental_id"), Times.parse(o.str("at")), currency,
                hold = o.str("hold_state"), holdUntil = Times.parse(o.str("hold_until")),
            )
        } ?: emptyList()

        /**
         * A rental is charged (and its host paid) about once a minute: one line per rental, reason and currency reads
         * better (credits on hold get their own line). Newest first; the time of a group is its newest change.
         */
        fun group(entries: List<LedgerEntry>): List<LedgerEntry> {
            val groups = LinkedHashMap<String, LedgerEntry>()
            entries.forEachIndexed { i, e ->
                val key = if (e.rentalId != null) "${e.reason}|${e.rentalId}|${e.currency}|${e.hold}" else "row$i"
                val old = groups[key]
                groups[key] = if (old == null) {
                    e
                } else {
                    old.copy(
                        deltaMicro = old.deltaMicro + e.deltaMicro,
                        at = maxOf(old.at ?: 0L, e.at ?: 0L).takeIf { it > 0 },
                        holdUntil = listOfNotNull(old.holdUntil, e.holdUntil).maxOrNull(),
                    )
                }
            }
            return groups.values.sortedByDescending { it.at ?: Long.MIN_VALUE }
        }
    }
}

/** What a rental was, to describe credit changes ("Rented RAM part -3.2"). */
data class RentalInfo(val kind: String?, val purpose: String?)

/** One change of my Trust Score (list_trust_events). */
data class TrustEvent(val kind: String?, val delta: Long, val reason: String?, val at: Long?, val text: String? = null) {
    companion object {
        fun parseList(value: Any?): List<TrustEvent> = (value as? JSONArray)?.objects()?.mapNotNull { o ->
            val delta = o.long("delta") ?: return@mapNotNull null
            TrustEvent(o.str("kind"), delta, o.str("reason"), Times.parse(o.str("at")), o.str("text"))
        } ?: emptyList()
    }
}

data class SharingItem(
    val device: String?,
    val deviceName: String?,
    val online: Boolean?,
    val kind: String?,
    val shareAs: String?,
    val active: Boolean?,
    val cap: Map<String, Double>?,
    val used: Map<String, Double>?,
    val acceptCashHours: Boolean? = null,
)

data class HostingItem(
    val rentalId: String?,
    val kind: String?,
    val purpose: String?,
    val state: String?,
    val role: String?,
    val device: String?,
    val renter: String?,
    val renterTrust: Long?,
    val spec: Map<String, Double>?,
    val createdAt: Long?,
    val earnedMicro: Long?,
    val payWith: String? = null,
    /** I gave notice: I stop sharing at this time and the rental moves to another host by itself. */
    val quitAt: Long? = null,
    /** The renter's username (hub v10), or null: show the ID. */
    val renterName: String? = null,
)

data class RentingItem(
    val rentalId: String?,
    val kind: String?,
    val purpose: String?,
    val state: String?,
    val spec: Map<String, Double>?,
    val host: String?,
    val hostOnline: Boolean?,
    val hostTrust: Long?,
    val createdAt: Long?,
    val chargedMicro: Long?,
    val payWith: String? = null,
    /** Bonus hours spent on this rental so far. */
    val hoursUsed: Double? = null,
    val endReason: String? = null,
    /** The host gave notice: they stop at this time and my rental moves to another host by itself. */
    val quitAt: Long? = null,
    /** The host's username (hub v10), or null: show the ID. */
    val hostName: String? = null,
    /**
     * False: the next PC costs more, and the hub waits for my yes in the Windows app (45 minutes, then the rental ends).
     * [priceBeforeMicro] and [priceAfterMicro] are its prices per hour, before and after the move.
     */
    val priceOk: Boolean? = null,
    val priceBeforeMicro: Long? = null,
    val priceAfterMicro: Long? = null,
)

/** Someone asks to use one of my computers with Bonus hours: I say yes or no within 10 minutes. */
data class RentalRequest(
    val rentalId: String,
    val kind: String?,
    val purpose: String?,
    /** My computer's alias. */
    val device: String?,
    val renter: String?,
    val renterTrust: Long?,
    val spec: Map<String, Double>?,
    val cashHoursAvailable: Double?,
    val expiresAt: Long?,
    /** The renter's username (hub v10), or null: show the ID. */
    val renterName: String? = null,
)

data class Overview(
    val now: Long?,
    val profile: Profile?,
    val sharing: List<SharingItem>?,
    val hosting: List<HostingItem>?,
    val renting: List<RentingItem>?,
    /** Bonus-hours requests waiting for my yes or no. Null on hubs without them. */
    val requests: List<RentalRequest>? = null,
) {
    /** Aliases of my computers (to tell whether I was the host of a rental). */
    val myDevices: Set<String>
        get() = (sharing.orEmpty().mapNotNull { it.device } + hosting.orEmpty().mapNotNull { it.device }).toSet()

    companion object {
        fun parse(o: JSONObject): Overview = Overview(
            now = Times.parse(o.str("now")),
            profile = o.obj("profile")?.let { Profile.parse(it) },
            sharing = o.arr("sharing")?.objects()?.map {
                SharingItem(
                    device = label(it, "device"),
                    deviceName = it.str("device_name"),
                    online = it.bool("online"),
                    kind = it.str("kind"),
                    shareAs = it.str("share_as"),
                    active = it.bool("active"),
                    cap = numbers(it.obj("cap")),
                    used = numbers(it.obj("used")),
                    acceptCashHours = it.bool("accept_cash_hours"),
                )
            },
            hosting = o.arr("hosting")?.objects()?.map {
                HostingItem(
                    rentalId = it.str("rental_id"),
                    kind = it.str("kind"),
                    purpose = it.str("purpose"),
                    state = it.str("state"),
                    role = it.str("role"),
                    device = label(it, "device"),
                    renter = label(it, "renter") ?: it.str("renter_alias"),
                    renterTrust = it.long("renter_trust"),
                    spec = numbers(it.obj("spec")),
                    createdAt = Times.parse(it.str("created_at")),
                    earnedMicro = it.long("earned_micro"),
                    payWith = it.str("pay_with"),
                    quitAt = Times.parse(it.str("quit_at")),
                    renterName = name(it, "renter_name"),
                )
            },
            renting = o.arr("renting")?.objects()?.map {
                val hostObj = it.obj("host")
                RentingItem(
                    rentalId = it.str("rental_id"),
                    kind = it.str("kind"),
                    purpose = it.str("purpose"),
                    state = it.str("state"),
                    spec = numbers(it.obj("spec")),
                    host = label(it, "host"),
                    hostOnline = it.bool("host_online") ?: hostObj?.bool("online"),
                    hostTrust = it.long("host_trust"),
                    createdAt = Times.parse(it.str("created_at")),
                    chargedMicro = it.long("charged_micro"),
                    payWith = it.str("pay_with"),
                    hoursUsed = it.double("hours_used"),
                    endReason = it.str("end_reason"),
                    quitAt = Times.parse(it.str("quit_at")),
                    hostName = name(it, "host_name"),
                    priceOk = it.bool("price_ok"),
                    priceBeforeMicro = it.long("price_before_micro"),
                    priceAfterMicro = it.long("price_after_micro"),
                )
            },
            requests = o.arr("requests")?.objects()?.mapNotNull {
                RentalRequest(
                    rentalId = it.str("rental_id") ?: return@mapNotNull null,
                    kind = it.str("kind"),
                    purpose = it.str("purpose"),
                    device = label(it, "device"),
                    renter = label(it, "renter"),
                    renterTrust = it.long("renter_trust"),
                    spec = numbers(it.obj("spec")),
                    cashHoursAvailable = it.double("cash_hours_available"),
                    expiresAt = Times.parse(it.str("expires_at")),
                    renterName = name(it, "renter_name"),
                )
            },
        )
    }
}

/** A username field (hub v10: host_name / renter_name): null or blank = the person shows their ID. */
internal fun name(o: JSONObject, key: String): String? = o.str(key)?.trim()?.takeIf { it.isNotEmpty() }

/** A field that is either a plain name/alias or an object like {alias, name}. */
internal fun label(o: JSONObject, key: String): String? {
    val nested = o.obj(key)
    if (nested != null) return nested.str("name")?.takeIf { it.isNotBlank() } ?: nested.str("alias")
    return o.str(key)?.takeIf { it.isNotBlank() }
}

internal fun numbers(o: JSONObject?): Map<String, Double>? {
    if (o == null) return null
    val out = LinkedHashMap<String, Double>()
    for (key in o.keys()) o.double(key)?.let { out[key] = it }
    return out
}

object Times {
    /** Parses a Postgres/ISO time like 2026-12-05T03:35:09.249123+00:00 into ms since 1970. */
    fun parse(text: String?): Long? {
        if (text.isNullOrBlank()) return null
        var s = text.trim().replace(' ', 'T')
        if (Regex("T.*[+-]\\d{2}$").containsMatchIn(s)) s += ":00"
        if (Regex("T.*[+-]\\d{4}$").containsMatchIn(s)) s = s.dropLast(2) + ":" + s.takeLast(2)
        return try {
            OffsetDateTime.parse(s).toInstant().toEpochMilli()
        } catch (e: Exception) {
            try {
                Instant.parse(s).toEpochMilli()
            } catch (e2: Exception) {
                null
            }
        }
    }
}
