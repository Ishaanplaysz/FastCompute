package com.fastcompute.app.ui

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.SystemClock
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.fastcompute.app.BuildConfig
import com.fastcompute.app.FastComputeApp
import com.fastcompute.app.MainActivity
import com.fastcompute.app.ads.AdReward
import com.fastcompute.app.ads.RewardedAds
import com.fastcompute.app.auth.GoogleAuthRequest
import com.fastcompute.app.auth.GoogleClient
import com.fastcompute.app.auth.Jwt
import com.fastcompute.app.auth.LoopbackServer
import com.fastcompute.app.auth.SignInService
import com.fastcompute.app.auth.Pkce
import com.fastcompute.app.auth.SignInCancelledException
import com.fastcompute.app.auth.SignInException
import com.fastcompute.app.auth.SignInPage
import com.fastcompute.app.data.Account
import com.fastcompute.app.data.ActivityRow
import com.fastcompute.app.data.AdAnswer
import com.fastcompute.app.data.AdState
import com.fastcompute.app.data.AgeGroup
import com.fastcompute.app.data.AppLog
import com.fastcompute.app.data.AppVersion
import com.fastcompute.app.data.BlockedException
import com.fastcompute.app.data.ConnectionCheck
import com.fastcompute.app.data.DeviceCode
import com.fastcompute.app.data.HelpDoc
import com.fastcompute.app.data.HubInfo
import com.fastcompute.app.data.HubStatus
import com.fastcompute.app.data.Notice
import com.fastcompute.app.data.OutOfSupportException
import com.fastcompute.app.data.UpdateManifest
import com.fastcompute.app.data.Updates
import com.fastcompute.app.data.HubConfig
import com.fastcompute.app.data.HubException
import com.fastcompute.app.data.HubNeedsUpdateException
import com.fastcompute.app.data.HubOfflineException
import com.fastcompute.app.data.Kinds
import com.fastcompute.app.data.LedgerEntry
import com.fastcompute.app.data.MarketActivity
import com.fastcompute.app.data.Offer
import com.fastcompute.app.data.Overview
import com.fastcompute.app.data.Profile
import com.fastcompute.app.data.PublicName
import com.fastcompute.app.data.SignedOutException
import com.fastcompute.app.data.TermsDoc
import com.fastcompute.app.data.TooOldToRentShareException
import com.fastcompute.app.data.TrustEvent
import com.fastcompute.app.data.adStatus
import com.fastcompute.app.data.claimAdRewardIfAllowed
import com.fastcompute.app.data.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException

data class MarketState(
    val loading: Boolean = false,
    /** Everything shared right now, most trusted first. */
    val offers: List<Offer> = emptyList(),
    val offersNeedUpdate: Boolean = false,
    /** Rentals running now (market_activity), aliases only. */
    val renting: List<ActivityRow>? = null,
    val rentingNeedsUpdate: Boolean = false,
    val error: String? = null,
    val updatedAt: Long? = null,
)

data class AccountState(
    val loading: Boolean = false,
    val profile: Profile? = null,
    val overview: Overview? = null,
    /** account_overview() is not on this hub yet (only the profile could be loaded). */
    val overviewNeedsUpdate: Boolean = false,
    /** Why my Trust Score changed lately, newest first (null = not loaded or not on this hub). */
    val trustEvents: List<TrustEvent>? = null,
    val error: String? = null,
    val updatedAt: Long? = null,
)

enum class HistorySegment(val label: String, val tag: String) {
    Mine("My rentals", "seg_mine"),
    Credits("Wallet", "seg_credits"),
    Everyone("Everyone", "seg_everyone"),
}

data class HistoryState(
    val loading: Boolean = false,
    /** My rentals now: waiting for a host's yes, or running (market_activity with p_mine). */
    val mineNow: List<ActivityRow>? = null,
    /** My rentals that finished in the last 7 days, as renter and as host. */
    val mineFinished: List<ActivityRow>? = null,
    /** Everyone's rentals that finished in the last 7 days (mine have mine = true). */
    val finished: List<ActivityRow>? = null,
    val finishedNeedsUpdate: Boolean = false,
    /** My credit and Bonus-hour changes, newest first, one line per rental and reason. */
    val credits: List<LedgerEntry>? = null,
    val creditsNeedUpdate: Boolean = false,
    val error: String? = null,
    val updatedAt: Long? = null,
) {
    /** Bonus hours spent per rental of mine (from the credit history), in hours. */
    val hoursUsedByRental: Map<String, Double>
        get() = credits.orEmpty().filter { it.isHours && it.rentalId != null && it.deltaMicro < 0 }
            .groupBy { it.rentalId!! }
            .mapValues { (_, rows) -> -rows.sumOf { it.deltaMicro } / 1000.0 }
}

data class ActionState(
    val claiming: Boolean = false,
    val signingOut: Boolean = false,
    /** The Bonus-hours request being answered now (one at a time). */
    val answering: String? = null,
)

/** Me > "Show a username instead of my ID": saving now, or what went wrong (the hub's words when they are plain). */
data class PublicNameState(val saving: Boolean = false, val error: String? = null)

/** Me > "Delete my account": the hub is deleting it now, or why it did not. */
data class DeleteAccountState(val deleting: Boolean = false, val error: String? = null)

/** [text] is the hub's own words. [connection]: the internet connection is blocked (it can end), not the account. */
data class BlockNotice(val text: String, val connection: Boolean, val canSignOut: Boolean)

/** The update download: [progress] in percent; [needsPermission]: Android must allow installing apps first. */
data class UpdateState(val downloading: Boolean = false, val progress: Int = 0, val error: String? = null, val needsPermission: Boolean = false)

/** A Help ticket ("Report a problem" or "Report"): sending, its number, or what went wrong. */
data class TicketState(val sending: Boolean = false, val number: String? = null, val error: String? = null, val report: Boolean = false)

/** Help > "Check my connection": each check and its result in simple words ([steps] empty: not run yet). */
data class ConnectionCheckState(val running: Boolean = false, val steps: List<ConnectionCheck.Step> = emptyList(), val at: Long? = null) {
    val allOk: Boolean get() = steps.isNotEmpty() && steps.all { it.ok }
}

class AppViewModel(app: Application) : AndroidViewModel(app) {
    private val fc = app as FastComputeApp
    private val hub = fc.hub
    private val store = hub.store
    private val google = GoogleClient.fromBuildConfig()
    val ads: RewardedAds = fc.ads

    val googleConfigured: Boolean get() = google.isConfigured
    val canUseLocalHub: Boolean get() = fc.settings.canUseLocalHub

    var hubConfig: HubConfig by mutableStateOf(hub.config)
        private set
    /** Accounts saved on this phone for the selected hub, oldest first. */
    var accounts: List<Account> by mutableStateOf(hub.accounts())
        private set
    /** The account used now, or null: the sign-in screen. */
    var current: Account? by mutableStateOf(hub.currentAccount())
        private set
    val signedIn: Boolean get() = current != null

    var signInBusy by mutableStateOf(false)
        private set
    var signInStatus by mutableStateOf<String?>(null)
        private set
    var signInError by mutableStateOf<String?>(null)
        private set

    /** The Terms and Privacy Notice bundled with the app (legal/terms.txt), or null if it could not be read. */
    val terms: TermsDoc? = TermsDoc.load(app)
    val termsVersion: String? get() = terms?.version
    /** The Terms screen shown before Google sign-in (also for "Add another account"). */
    var termsBeforeSignIn by mutableStateOf(false)
        private set
    /** Who agreed on that screen; sent to the hub (accept_terms) right after the sign-in. */
    private var agreedAgeGroup: AgeGroup? = null
    var acceptingTerms by mutableStateOf(false)
        private set
    var termsError by mutableStateOf<String?>(null)
        private set
    /** Signed in, but this person has not agreed to this version of the Terms yet: the app waits for that. */
    val termsNeeded: Boolean get() = signedIn && TermsDoc.needsAgreement(account.profile, termsVersion)

    /** The hub refuses this account or this internet connection: a full-screen notice with the hub's words. */
    var blocked by mutableStateOf<BlockNotice?>(null)
        private set

    var market by mutableStateOf(MarketState())
        private set
    var account by mutableStateOf(AccountState())
        private set
    var history by mutableStateOf(HistoryState())
        private set
    var historySegment by mutableStateOf(HistorySegment.Mine)
    var actions by mutableStateOf(ActionState())
        private set
    var publicName by mutableStateOf(PublicNameState())
        private set
    var deleteAccount by mutableStateOf(DeleteAccountState())
        private set

    /** Usernames need hub v10 (its profile has public_name); older hubs hide the option. */
    val publicNameSupported: Boolean
        get() = account.profile?.hasPublicName == true || (hubInfo?.hub ?: 0) >= 10

    /** Hub time minus phone time, so countdowns follow the hub's clock. */
    var clockSkewMs by mutableStateOf(0L)
        private set

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val messages: SharedFlow<String> = _messages

    /** +1 whenever the account (or hub) changes: answers for an older account are dropped. */
    private var generation = 0
    private var signInJob: Job? = null
    /** After a sign-in: keeps the app awake until it is back in front, so it can load the new account (Android 15+). */
    private var keepAwakeJob: Job? = null
    /** The last automatic retry after the hub could not be reached (elapsedRealtime). */
    private var lastOfflineRetryAt = 0L
    private var loopback: LoopbackServer? = null
    private var browserOpen = false
    private var marketJob: Job? = null
    private var accountJob: Job? = null
    private var accountAgain = false
    private var historyJob: Job? = null
    private var previewJob: Job? = null
    private val claiming = HashSet<String>()

    /** The hub's latest answer about ads (hub v9: ad_status, claim_ad_reward and profile.ad); null on older hubs. */
    var ad by mutableStateOf<AdAnswer?>(null)
        private set
    /** A watched ad's reward is being checked by the hub (AdMob server-side verification, or "pending"). */
    var adChecking by mutableStateOf(false)
        private set
    private var adAskJob: Job? = null
    private var adTimerJob: Job? = null
    private var adCheckJob: Job? = null

    /** Green "Working", red "Offline" or amber "Updating" (null: no answer yet). */
    var hubStatus by mutableStateOf<HubStatus?>(null)
        private set
    var hubInfo by mutableStateOf<HubInfo?>(null)
        private set
    /** This phone's compatibility version is no longer served. Nothing else of the app can be used. */
    var outOfSupport by mutableStateOf<String?>(null)
        private set
    /**
     * View only (hub v15): this app version is older than the hub's active_min, so it can't rent, share or earn credits
     * from ads any more. Everything else still works (wallet, history, saying no to requests, updates); a banner asks
     * to update.
     */
    var tooOldToRentShare by mutableStateOf(false)
        private set
    /** A signed, checked update that is newer than this app (and already known to the hub). */
    var updateOffer by mutableStateOf<UpdateManifest?>(null)
        private set
    var updateDismissed by mutableStateOf(false)
        private set
    var update by mutableStateOf(UpdateState())
        private set
    /** "What's new in V..." after an update: version to notes, shown once. */
    var whatsNew by mutableStateOf<Pair<String, String>?>(null)
        private set
    var notices by mutableStateOf<List<Notice>>(emptyList())
        private set
    var ticket by mutableStateOf(TicketState())
        private set
    var connectionCheck by mutableStateOf(ConnectionCheckState())
        private set
    val help: HelpDoc? = HelpDoc.load(app)
    val supportEmail: String get() = hubInfo?.support?.takeIf { it.contains('@') } ?: HelpDoc.SUPPORT_EMAIL
    val discordInvite: String get() = HubInfo.discordInvite(hubInfo)
    val hasAppNotes: Boolean get() = !AppLog.isEmpty()
    private val updatePrefs = app.getSharedPreferences("updates", android.content.Context.MODE_PRIVATE)
    private var latestManifest: UpdateManifest? = null

    init {
        hub.onBlocked = { e -> viewModelScope.launch(Dispatchers.Main.immediate) { showBlocked(e) } }
        hub.onOutOfSupport = { viewModelScope.launch(Dispatchers.Main.immediate) { showOutOfSupport() } }
        hub.onTooOldToRentShare = { viewModelScope.launch(Dispatchers.Main.immediate) { showTooOldToRentShare() } }
        hub.onStatus = { s -> viewModelScope.launch(Dispatchers.Main.immediate) { applyHubStatus(s) } }
        noteUpdateDone()
        if (signedIn) refreshAccount()
        // The hub's versions (out of support?) and signed updates: now and every 6 hours. Known problems: every hour.
        viewModelScope.launch {
            while (true) {
                checkHub()
                checkForUpdate()
                delay(6 * 60 * 60_000L)
            }
        }
        viewModelScope.launch {
            while (true) {
                loadNotices()
                delay(60 * 60_000L)
            }
        }
    }

    /** A banned account or a blocked connection. Once shown, nothing asks the hub again until "Try again". */
    private fun showBlocked(e: BlockedException) {
        val forCurrent = e.accountKey == null || e.accountKey == current?.key
        // A ban for another saved account (a late ad reward) only matters when that account is used or signs in.
        if (!e.connection && !forCurrent && !signInBusy) return
        debug("blocked by the hub (${if (e.connection) "connection" else "account"})")
        blocked = BlockNotice(e.message.orEmpty(), e.connection, canSignOut = signedIn && (e.connection || forCurrent))
        ads.setAudience(null)
    }

    /** "Try again" (a blocked connection may be free again) or "OK": close the notice; the next request decides. */
    fun closeBlocked(tryAgain: Boolean) {
        blocked = null
        if (tryAgain && signedIn) refreshAccount()
    }

    private fun say(text: String) {
        _messages.tryEmit(text)
    }

    private fun debug(text: String) {
        if (BuildConfig.DEBUG) Log.d(TAG, text)
        AppLog.add(text)
    }

    // ------------------------------------------------------------------ hub version, updates, known problems, help


    private fun showOutOfSupport() {
        if (outOfSupport == null) debug("this app version is out of support")
        outOfSupport = OutOfSupportException.phoneMessage
        ads.setAudience(null)
    }

    private fun showTooOldToRentShare() {
        if (!tooOldToRentShare) debug("this app version can't rent or share any more (view only)")
        tooOldToRentShare = true
        ads.setAudience(null)
    }

    /** "Updating" stays for 30 seconds after the hub last said a function is missing (other answers may still work). */
    private var updatingUntil = 0L

    private fun applyHubStatus(s: HubStatus) {
        val now = android.os.SystemClock.elapsedRealtime()
        if (s == HubStatus.Updating) updatingUntil = now + 30_000
        val shown = if (s == HubStatus.Working && now < updatingUntil) HubStatus.Updating else s
        if (hubStatus != shown) debug("hub status: $shown")
        hubStatus = shown
    }

    /** hub_info works signed out: is this app version still served? (Also lights the status light.) */
    private suspend fun checkHub() {
        val url = hubConfig.url
        try {
            val info = hub.hubInfo()
            if (url != hubConfig.url) return
            hubInfo = info
            if (info.outOfSupport()) showOutOfSupport()
            // A hub that serves this version again (its minimum went down) opens the app again.
            else if (outOfSupport != null && hubStatus == HubStatus.Working) outOfSupport = null
            // Older than the hub's active_min: view only. A hub that lets this version rent and share again ends it.
            if (info.tooOldToRentShare()) {
                showTooOldToRentShare()
            } else if (tooOldToRentShare) {
                debug("this app version may rent and share again")
                tooOldToRentShare = false
            }
            updateAdAudience()
            offerUpdateIfReady()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            debug("hub_info: ${e.javaClass.simpleName}")
        }
    }

    /** Help > "Check my connection" (also offered when sign-in fails): which part of the connection does not work. */
    fun checkConnection() {
        if (connectionCheck.running) return
        connectionCheck = connectionCheck.copy(running = true)
        viewModelScope.launch {
            val cfg = hubConfig
            val steps = try {
                withContext(Dispatchers.IO) { ConnectionCheck.run(cfg.url, cfg.apiKey) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                listOf(ConnectionCheck.Step("Connection check", false, "The check itself failed (${e.javaClass.simpleName})."))
            }
            for (s in steps) debug("connection check: ${if (s.ok) "OK" else "PROBLEM"} - ${s.name}: ${s.detail}")
            connectionCheck = ConnectionCheckState(false, steps, System.currentTimeMillis())
            if (steps.any { it.name == "FastCompute hub" && it.ok }) checkHub()
        }
    }

    /** latest.json and its signature from GitHub Releases. Anything that does not verify is ignored.
     *  Store builds never look: the app store installs their updates. */
    private suspend fun checkForUpdate() {
        if (!BuildConfig.SELF_UPDATE) return
        val m = withContext(Dispatchers.IO) {
            try {
                val (s1, json) = Updates.get(Updates.LATEST_JSON, 256 * 1024)
                val (s2, sig) = Updates.get(Updates.LATEST_SIG, 8 * 1024)
                if (s1 != 200 || s2 != 200) {
                    debug("no update information (HTTP $s1 / $s2)")
                    return@withContext null
                }
                if (!Updates.verify(json, String(sig, Charsets.US_ASCII))) {
                    debug("latest.json did not verify: ignored")
                    return@withContext null
                }
                UpdateManifest.parse(String(json, Charsets.UTF_8)).also { if (it == null) debug("latest.json: missing parts") }
            } catch (e: Exception) {
                debug("update check: ${e.javaClass.simpleName}")
                null
            }
        } ?: return
        latestManifest = m
        debug("verified latest.json: Android V${m.androidVersion} (code ${m.androidVersionCode})")
        offerUpdateIfReady()
        noteUpdateDone()
    }

    private fun offerUpdateIfReady() {
        val m = latestManifest ?: return
        if (UpdateManifest.shouldOffer(m, BuildConfig.VERSION_CODE, hubInfo?.latest)) {
            if (updateOffer?.androidVersionCode != m.androidVersionCode) updateDismissed = false
            updateOffer = m
        } else updateOffer = null
    }

    fun dismissUpdate() {
        updateDismissed = true
    }

    /** Me > "FastCompute V... is ready": show the update again. */
    fun reopenUpdate() {
        updateDismissed = false
    }

    /** After an update: "What's new in V<this version>" once, with the notes kept when it was installed. */
    private fun noteUpdateDone() {
        val now = BuildConfig.VERSION_NAME
        val last = updatePrefs.getString("last_run_version", null)
        if (last != now) {
            updatePrefs.edit().putString("last_run_version", now).apply {
                if (last != null && AppVersion.isOlder(last, now)) putString("whats_new_due", now)
            }.apply()
        }
        if (updatePrefs.getString("whats_new_due", null) != now) return
        val notes = updatePrefs.getString("notes_$now", null) ?: latestManifest?.takeIf { it.androidVersion == now }?.notes
        if (!notes.isNullOrBlank()) whatsNew = now to notes
    }

    fun closeWhatsNew() {
        whatsNew = null
        updatePrefs.edit().remove("whats_new_due").apply()
    }

    /** "Install now": downloads into the app's cache, checks size and SHA-256, then asks Android to install it. */
    fun installUpdate(context: android.content.Context) {
        if (!BuildConfig.SELF_UPDATE) return
        val m = updateOffer ?: return
        if (update.downloading) return
        if (!context.packageManager.canRequestPackageInstalls()) {
            update = update.copy(needsPermission = true, error = null)
            return
        }
        update = UpdateState(downloading = true)
        val target = java.io.File(context.cacheDir, "updates/${m.androidFile}")
        viewModelScope.launch {
            val problem = withContext(Dispatchers.IO) {
                Updates.download(m, target) { got -> update = update.copy(progress = (got * 100 / m.androidSize).toInt()) }
            }
            if (problem != null) {
                debug("update download failed")
                update = UpdateState(error = problem)
                return@launch
            }
            m.notes?.takeIf { it.isNotBlank() }?.let { updatePrefs.edit().putString("notes_${m.androidVersion}", it).apply() }
            update = UpdateState()
            try {
                val uri = androidx.core.content.FileProvider.getUriForFile(context, "${context.packageName}.files", target)
                context.startActivity(
                    Intent(Intent.ACTION_VIEW)
                        .setDataAndType(uri, "application/vnd.android.package-archive")
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            } catch (e: Exception) {
                debug("installer did not open: ${e.javaClass.simpleName}")
                update = UpdateState(error = "Android could not open the installer. Please try again.")
            }
        }
    }

    fun closeInstallPermission() {
        update = update.copy(needsPermission = false)
    }

    /** Known problems (status/notices.json on GitHub). A missing file means no notices. */
    private suspend fun loadNotices() {
        val list = withContext(Dispatchers.IO) {
            try {
                val (status, body) = Updates.get(Updates.NOTICES, 64 * 1024)
                if (status == 200) Notice.parseList(String(body, Charsets.UTF_8)) else emptyList()
            } catch (e: Exception) {
                null
            }
        } ?: return
        val dismissed = updatePrefs.getStringSet("dismissed_notices", emptySet()).orEmpty()
        notices = list.filter { it.id !in dismissed }
    }

    fun dismissNotice(id: String) {
        val dismissed = updatePrefs.getStringSet("dismissed_notices", emptySet()).orEmpty() + id
        updatePrefs.edit().putStringSet("dismissed_notices", dismissed).apply()
        notices = notices.filter { it.id != id }
    }

    /** Help > "Report a problem". */
    fun reportProblem(text: String, addNotes: Boolean) {
        sendTicket(JSONObject().put("p_kind", "problem").put("p_text", text.trim()).put("p_platform", "phone")
            .apply { if (addNotes) put("p_logs", AppLog.text()) }, report = false)
    }

    /** "Report" on one of my rentals: the hub finds the other side; they never learn who reported them. */
    fun reportUser(rentalId: String, reason: String, text: String) {
        sendTicket(JSONObject().put("p_kind", "report").put("p_rental", rentalId).put("p_reason", reason)
            .put("p_text", text.trim()).put("p_platform", "phone"), report = true)
    }

    fun clearTicket() {
        if (!ticket.sending) ticket = TicketState()
    }

    private fun sendTicket(args: JSONObject, report: Boolean) {
        val acct = current ?: return
        if (ticket.sending) return
        ticket = TicketState(sending = true, report = report)
        viewModelScope.launch {
            ticket = try {
                val code = (hub.rpc("submit_ticket", args, acct) as? JSONObject)?.str("ticket")
                    ?: throw HubException("The hub sent an empty answer.")
                debug("ticket sent: $code")
                TicketState(number = code, report = report)
            } catch (e: CancellationException) {
                throw e
            } catch (e: HubException) {
                // The hub's own sentences here are plain ("You sent 5 reports in the last hour ...").
                val said = e.detail?.takeIf { it.startsWith("You sent ") || it.startsWith("Please write") || it.startsWith("That is too long") }
                TicketState(error = said ?: friendly(e), report = report)
            } catch (e: Exception) {
                TicketState(error = friendly(e), report = report)
            }
        }
    }

    // ------------------------------------------------------------------ accounts

    private fun reloadAccounts() {
        hubConfig = hub.config
        accounts = hub.accounts()
        current = hub.currentAccount()
    }

    /** After a switch, sign-in, sign-out or hub change: drop everything shown for the old account. */
    private fun onAccountChanged(message: String? = null) {
        generation++
        marketJob?.cancel()
        accountJob?.cancel()
        historyJob?.cancel()
        accountAgain = false
        market = MarketState()
        account = AccountState()
        history = HistoryState()
        actions = ActionState()
        publicName = PublicNameState()
        clearDeleteAccountError()
        termsError = null
        blocked = null
        // Ads: the new account's own answer comes with its profile (and its timers start again).
        adAskJob?.cancel()
        adTimerJob?.cancel()
        adCheckJob?.cancel()
        ad = null
        adChecking = false
        // Ads wait for the new account's profile: under-18 accounts get child-safe ad settings.
        ads.setAudience(null)
        reloadAccounts()
        if (signedIn) {
            signInError = null
            refreshAccount()
        } else {
            signInError = message
        }
    }

    /** Uses another saved account (tap in the Accounts card, or "Continue as" on the sign-in screen). */
    fun switchAccount(key: String) {
        if (key == current?.key || signInBusy || actions.signingOut) return
        val target = accounts.firstOrNull { it.key == key } ?: return
        store.setCurrent(hubConfig.url, key)
        onAccountChanged()
        say("Now using ${target.displayName}")
    }

    /** Forgets a saved account that is not used now (and ends its session on the hub). */
    fun removeAccount(key: String) {
        val target = accounts.firstOrNull { it.key == key } ?: return
        if (target.key == current?.key) return
        viewModelScope.launch {
            val removed = hub.forget(target)
            reloadAccounts()
            if (removed != null) {
                say("${target.displayName} was removed from this phone.")
                hub.endSession(removed)
            }
        }
    }

    /** Signs the account used now out on this phone (only this phone: scope=local) and removes it. */
    fun signOut() {
        val target = current ?: return
        if (actions.signingOut) return
        actions = actions.copy(signingOut = true)
        viewModelScope.launch {
            val removed = hub.forget(target)
            onAccountChanged()
            removed?.let { hub.endSession(it) }
        }
    }

    fun clearDeleteAccountError() {
        if (!deleteAccount.deleting) deleteAccount = DeleteAccountState()
    }

    /**
     * Deletes the account used now for good. Nothing on this phone changes before the hub's OK; then everything saved
     * for this account goes too. Other accounts on this phone stay.
     */
    fun deleteMyAccount() {
        val target = current ?: return
        if (deleteAccount.deleting) return
        deleteAccount = DeleteAccountState(deleting = true)
        viewModelScope.launch {
            try {
                hub.deleteMyAccount(target)
                deleteAccount = DeleteAccountState()
                AppLog.clear()
                Avatars.forget(target.avatarUrl)
                // Another refresh may have noticed the missing account first: then nobody is signed in already.
                if (current == null || current?.key == target.key) onAccountChanged() else reloadAccounts()
                say("Your account was deleted.")
            } catch (e: CancellationException) {
                throw e
            } catch (e: SignedOutException) {
                deleteAccount = DeleteAccountState()
                handleSignedOut(e)
            } catch (e: Exception) {
                deleteAccount = DeleteAccountState(error = deleteAccountError(e))
            }
        }
    }

    private fun handleSignedOut(e: SignedOutException) {
        val name = e.accountName ?: "This account"
        val wasCurrent = e.accountKey == null || e.accountKey == current?.key
        if (wasCurrent) {
            onAccountChanged("$name was signed out. Please sign in again.")
        } else {
            reloadAccounts()
            say("$name was signed out. Sign in again to use it.")
        }
    }

    // ------------------------------------------------------------------ sign-in

    /** "Sign in with Google" and "Add another account" show the Terms first; Google opens after "Agree and continue". */
    fun askTermsBeforeGoogle() {
        if (!google.isConfigured) {
            showSignInError("Google sign-in is not set up on this build.")
            return
        }
        if (signInJob?.isActive == true) return
        signInError = null
        termsBeforeSignIn = true
    }

    fun cancelTermsBeforeGoogle() {
        termsBeforeSignIn = false
    }

    fun agreeAndSignInWithGoogle(age: AgeGroup, openBrowser: (String) -> Unit) {
        termsBeforeSignIn = false
        agreedAgeGroup = age
        signInWithGoogle(openBrowser)
    }

    /** The blocking Terms screen: this person agrees now (or signs out instead). */
    fun acceptTerms(age: AgeGroup) {
        val acct = current ?: return
        if (acceptingTerms) return
        acceptingTerms = true
        termsError = null
        val gen = generation
        viewModelScope.launch {
            try {
                val profile = acceptTermsFor(acct, age, quiet = false)
                if (gen == generation) {
                    if (profile != null) account = account.copy(profile = profile)
                    updateAdAudience()
                    refreshAccount()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: SignedOutException) {
                handleSignedOut(e)
            } catch (e: Exception) {
                if (gen == generation) termsError = friendly(e)
            } finally {
                acceptingTerms = false
            }
        }
    }

    /** Tells the hub this person agreed to the bundled Terms. [quiet]: problems only mean the app asks again later. */
    private suspend fun acceptTermsFor(acct: Account, age: AgeGroup, quiet: Boolean = true): Profile? {
        val version = termsVersion ?: return null
        val args = JSONObject().put("p_version", version).put("p_age_group", age.wire).put("p_client", "phone")
        return try {
            (hub.rpc("accept_terms", args, acct) as? JSONObject)?.let { Profile.parse(it) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!quiet) throw e
            debug("accept_terms failed: ${e.javaClass.simpleName}")
            null
        }
    }
    /** Google sign-in with the account chooser. The new account is added and used; others stay saved. */
    fun signInWithGoogle(openBrowser: (String) -> Unit) {
        if (!google.isConfigured) {
            showSignInError("Google sign-in is not set up on this build.")
            return
        }
        if (signInJob?.isActive == true) return
        signInError = null
        signInJob = viewModelScope.launch {
            signInBusy = true
            signInStatus = "Finish signing in with Google in the browser."
            val request = GoogleAuthRequest()
            var server: LoopbackServer? = null
            var callback: LoopbackServer.Callback? = null
            var added: Account? = null
            var done = false
            val savedBefore = accounts.map { it.key }.toSet()
            try {
                val srv = withContext(Dispatchers.IO) { LoopbackServer(request.state) }
                server = srv
                loopback = srv
                debug("Sign-in helper is waiting on 127.0.0.1:${srv.port}")
                // Debug builds only (automated tests send fake answers to the helper). The state works once; not in the app's notes.
                if (BuildConfig.DEBUG) Log.d(TAG, "Sign-in state for tests: ${request.state}")
                // Android freezes background apps within seconds: without this the helper can't answer Google's redirect.
                keepAwakeJob?.cancel()
                SignInService.start(getApplication())
                browserOpen = true
                openBrowser(request.authUrl(google, srv.redirectUri))
                val cb = srv.awaitCallback()
                callback = cb
                browserOpen = false
                signInStatus = "Signing you in..."
                val redirectUri = srv.redirectUri
                val idToken = withContext(Dispatchers.IO) { request.exchangeCode(google, cb.code, redirectUri) }
                val claims = Jwt.claims(idToken)
                val acct = hub.signInWithGoogle(idToken, request.rawNonce)
                added = acct
                val created = ensureProfile(acct)
                // They agreed on the Terms screen before Google opened: tell the hub now (if that fails, the app asks again).
                val agreed = agreedAgeGroup?.let { acceptTermsFor(acct, it) }
                val profile = agreed ?: created
                // The browser has been waiting: now it can show the real result, with a hello.
                cb.finish(SignInPage.render(SignInPage.Kind.OK, SignInPage.firstName(claims.str("given_name"), profile?.name ?: claims.str("name"))))
                callback = null
                completeSignIn(acct, profile, firstTime = agreed != null && created?.termsVersion == null)
                done = true
                viewModelScope.launch {
                    delay(2_500)
                    bringAppToFront()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: SignInCancelledException) {
                showSignInError("Sign-in was cancelled.")
            } catch (e: Exception) {
                debug("sign-in failed: ${e.javaClass.simpleName} ${(e as? SignInException)?.detail ?: ""}")
                showSignInError(friendly(e))
            } finally {
                callback?.close() // the browser shows "Something went wrong" if it was still waiting
                agreedAgeGroup = null
                // An account that was already on the phone keeps its (new) tokens; only a brand-new one is undone.
                if (!done) added?.takeIf { it.key !in savedBefore }?.let { undoAdd(it) }
                browserOpen = false
                server?.close()
                loopback = null
                if (done) {
                    SignInService.signedIn(getApplication())
                    // Signed in, but the browser is still in front: Android 15+ blocks the network of apps in the
                    // background, so the new account could not load ("Can't reach the FastCompute hub"). Stay awake
                    // until the app is back in front (onActivityResumed), at most a minute and a half.
                    keepAwakeJob = viewModelScope.launch {
                        delay(KEEP_AWAKE_AFTER_SIGN_IN_MS)
                        SignInService.stop()
                    }
                } else {
                    SignInService.stop()
                }
                signInBusy = false
                signInStatus = null
            }
        }
    }

    /** A sign-in that failed half-way must not leave an account on the phone. */
    private fun undoAdd(acct: Account) {
        if (acct.key == current?.key) return
        viewModelScope.launch {
            hub.forget(acct)?.let { hub.endSession(it) }
            reloadAccounts()
        }
    }

    private fun showSignInError(message: String) {
        signInError = message
        if (signedIn) say(message)
    }

    /** Called when the app comes back to the front. Coming back from the browser without an answer = cancel. */
    fun onActivityResumed() {
        // Back in front after a sign-in: the app may use the network again, so it no longer needs to stay awake.
        if (keepAwakeJob?.isActive == true && !browserOpen && signInJob?.isActive != true) {
            keepAwakeJob?.cancel()
            SignInService.stop()
        }
        // Loads that failed while the app was in the background (or offline) are tried again by themselves.
        if (signedIn && !signInBusy && (hubStatus == HubStatus.Offline || account.error != null)) retryAfterOffline()
        if (!browserOpen) return
        val server = loopback ?: return
        viewModelScope.launch {
            delay(1500)
            if (browserOpen && loopback === server && !server.answered) {
                signInJob?.cancel()
                if (SignInService.timedOut) {
                    // After about 3 minutes Android stops letting the browser reach the app; Google's answer is lost.
                    debug("sign-in cancelled: back from the browser after the keep-awake time ran out")
                    showSignInError("Signing in took too long. Please try again, and finish within 3 minutes.")
                } else {
                    debug("sign-in cancelled: back from the browser without an answer")
                    showSignInError("Sign-in was cancelled.")
                }
            }
        }
    }

    /**
     * The hub could not be reached (or the account did not load) and the app is in front again: try once more by
     * itself. Covers loads that Android blocked while the app was in the background, and a network that came back.
     */
    private fun retryAfterOffline() {
        val now = SystemClock.elapsedRealtime()
        if (now - lastOfflineRetryAt < 5_000) return
        lastOfflineRetryAt = now
        debug("back in front after a hub problem: trying again")
        viewModelScope.launch { checkHub() }
        refreshAccount()
        if (market.error != null) refreshMarket()
        if (history.error != null) refreshHistory()
    }

    /** Tries to come back from the browser by itself (Android may block this; the page also has a button). */
    private fun bringAppToFront() {
        val context = getApplication<Application>()
        try {
            context.startActivity(
                Intent(context, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            )
        } catch (e: Exception) {
            Log.w(TAG, "could not bring the app to the front: ${e.javaClass.simpleName}")
        }
    }

    /** Local test hub only (debug builds). Signed in already? The test account is added and used. */
    fun devLogin(name: String, onDone: () -> Unit = {}) {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) {
            signInError = "Type a name first."
            return
        }
        if (signInJob?.isActive == true) return
        signInError = null
        signInJob = viewModelScope.launch {
            signInBusy = true
            signInStatus = "Signing in..."
            try {
                val acct = hub.devLogin(trimmed)
                val profile = ensureProfile(acct)
                completeSignIn(acct, profile)
                onDone()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                signInError = friendly(e)
            } finally {
                signInBusy = false
                signInStatus = null
            }
        }
    }

    /**
     * Creates the profile on the first sign-in (with the free 200 credits: hub v14 gives them once per PC or phone, so
     * this phone's scrambled code goes with it); safe to call every time. A hub before v14 is asked without the code.
     */
    private suspend fun ensureProfile(acct: Account): Profile? {
        val profile = profileWithCode(acct)
        if (profile != null) store.updateProfile(acct.key, profile.name, profile.email, profile.avatarUrl)
        return profile
    }

    private suspend fun profileWithCode(acct: Account): Profile? {
        val code = withContext(Dispatchers.IO) { DeviceCode.get(getApplication()) }
        val answer = try {
            hub.rpc("ensure_profile", JSONObject().put("p_pc_code", code), acct)
        } catch (e: HubNeedsUpdateException) {
            hub.rpc("ensure_profile", account = acct)
        }
        return (answer as? JSONObject)?.let { Profile.parse(it) }
    }

    private fun completeSignIn(acct: Account, profile: Profile?, firstTime: Boolean = false) {
        val hadOthers = accounts.any { it.key != acct.key }
        store.setCurrent(hubConfig.url, acct.key)
        onAccountChanged()
        if (profile != null) account = account.copy(profile = profile)
        updateAdAudience()
        // Hub v14: a new account that did not get the free 200 credits is told why (once, when it agreed to the Terms).
        val noGift = if (firstTime) profile?.giftNote?.takeIf { profile?.giftGiven == false } else null
        when (noGift) {
            Profile.GIFT_PC_USED -> say("This phone already gave its free 200 credits to another account, so this one starts with 0.")
            Profile.GIFT_REJOINED -> say("Welcome back! Creating an account again does not give another 200 free credits.")
            Profile.GIFT_IP_USED -> say("This internet connection reached the welcome gift limit. Open FastCompute again tomorrow to try for 200 free credits.")
            else -> if (hadOthers) say("Now using ${current?.displayName ?: "the new account"}")
        }
    }

    // ------------------------------------------------------------------ developer (debug builds)

    /**
     * Debug builds: shows the page the browser gets after Google sign-in, through the same one-time helper
     * (the browser waits until the app answers, like a real sign-in).
     */
    fun previewSignInPage(openBrowser: (String) -> Unit) {
        if (!BuildConfig.DEBUG || previewJob?.isActive == true) return
        previewJob = viewModelScope.launch {
            val state = Pkce.randomToken(16)
            val server = try {
                withContext(Dispatchers.IO) { LoopbackServer(state, timeoutMs = 60_000) }
            } catch (e: Exception) {
                return@launch
            }
            try {
                openBrowser("${server.redirectUri}/?state=$state&code=preview")
                val cb = server.awaitCallback()
                delay(600)
                cb.finish(SignInPage.render(SignInPage.Kind.OK, SignInPage.firstName(null, current?.displayName)))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                debug("sign-in page preview stopped: ${e.javaClass.simpleName}")
            } finally {
                server.close()
            }
        }
    }

    fun useLocalHub(url: String): Boolean {
        try {
            fc.settings.useLocal(url)
        } catch (e: IllegalArgumentException) {
            say(e.message ?: "That address does not look right.")
            return false
        }
        onAccountChanged()
        hubChanged()
        return true
    }

    fun useProductionHub() {
        fc.settings.useProduction()
        onAccountChanged()
        hubChanged()
    }

    /** Another hub: what the old one said about this app version does not count there, so it is asked again. */
    private fun hubChanged() {
        hubInfo = null
        updateOffer = null
        tooOldToRentShare = false
        viewModelScope.launch { checkHub() }
    }

    // ------------------------------------------------------------------ market

    fun refreshMarket() {
        val acct = current ?: return
        if (marketJob?.isActive == true) return
        val gen = generation
        marketJob = viewModelScope.launch {
            market = market.copy(loading = true)
            val sentAt = System.currentTimeMillis()
            val activityCall = async { attempt { hub.rpc("market_activity", JSONObject().put("p_limit", 30), acct) } }
            val offersResult = attempt { loadOffers(acct) }
            val activityResult = activityCall.await()
            if (gen != generation) return@launch
            val failures = listOfNotNull(offersResult.exceptionOrNull(), activityResult.exceptionOrNull())
            failures.filterIsInstance<SignedOutException>().firstOrNull()?.let {
                handleSignedOut(it)
                return@launch
            }
            val error = failures.firstOrNull { it !is HubNeedsUpdateException }?.let { friendly(it) }
            val activity = (activityResult.getOrNull() as? JSONObject)?.let { MarketActivity.parse(it) }
            val activityNeedsUpdate = activityResult.exceptionOrNull() is HubNeedsUpdateException
            val receivedAt = System.currentTimeMillis()
            activity?.now?.let { clockSkewMs = it - (sentAt + receivedAt) / 2 }
            market = MarketState(
                loading = false,
                offers = offersResult.getOrNull() ?: market.offers,
                offersNeedUpdate = offersResult.exceptionOrNull() is HubNeedsUpdateException,
                renting = activity?.renting ?: if (activityNeedsUpdate) null else market.renting,
                rentingNeedsUpdate = activityNeedsUpdate,
                error = error,
                updatedAt = if (error == null) receivedAt else market.updatedAt,
            )
        }
    }

    /**
     * Everything shared right now, most trusted first: whole PCs, graphics cards and storage (hubs from v3 take
     * p_share_as). Older hubs answer PGRST202 for p_share_as; then the plain call per kind is used.
     */
    private suspend fun loadOffers(acct: Account): List<Offer> = coroutineScope {
        fun args(kind: String) = JSONObject().put("p_kind", kind).put("p_need", JSONObject.NULL).put("p_limit", 50)
        val all = try {
            SHARE_TYPES.map { (kind, shareAs) ->
                async { Offer.parseList(hub.rpc("list_offers", args(kind).put("p_share_as", shareAs), acct), kind) }
            }.awaitAll().flatten()
        } catch (e: HubNeedsUpdateException) {
            Kinds.ALL.map { kind -> async { Offer.parseList(hub.rpc("list_offers", args(kind), acct), kind) } }.awaitAll().flatten()
        }
        all.filter { Kinds.isWholeShare(it.shareAs) }.distinctBy { it.offerId }.withIndex()
            .sortedWith(compareByDescending<IndexedValue<Offer>> { it.value.trust ?: Long.MIN_VALUE }.thenBy { it.index })
            .map { it.value }
    }

    // ------------------------------------------------------------------ account (Wallet + Me)

    fun refreshAccount() {
        val acct = current ?: return
        // Asked again while a refresh is running: run once more afterwards, so the screen ends up with data
        // at least as new as the request.
        if (accountJob?.isActive == true) {
            accountAgain = true
            return
        }
        val gen = generation
        accountJob = viewModelScope.launch {
            do {
                accountAgain = false
                loadAccount(acct, gen)
            } while (accountAgain && gen == generation)
            if (gen == generation) retryPendingAdReward(acct)
        }
    }

    private suspend fun loadAccount(acct: Account, gen: Int) {
        account = account.copy(loading = true)
        try {
            val sentAt = System.currentTimeMillis()
            // Trust Score changes come with the account; hubs without list_trust_events just hide them.
            val (overview, trustResult) = coroutineScope {
                val trustCall = async { attempt { hub.rpc("list_trust_events", JSONObject().put("p_limit", 20), acct) } }
                val ov = try {
                    (hub.rpc("account_overview", account = acct) as? JSONObject)?.let { Overview.parse(it) }
                } catch (e: HubNeedsUpdateException) {
                    null
                }
                ov to trustCall.await()
            }
            val receivedAt = System.currentTimeMillis()
            val trustEvents = trustResult.getOrNull()?.let { TrustEvent.parseList(it) } ?: account.trustEvents
            val state = if (overview != null) {
                AccountState(profile = overview.profile ?: account.profile, overview = overview, trustEvents = trustEvents, updatedAt = receivedAt)
            } else {
                val profile = profileWithCode(acct)
                AccountState(profile = profile ?: account.profile, overviewNeedsUpdate = true, trustEvents = trustEvents, updatedAt = receivedAt)
            }
            if (gen != generation) return
            overview?.now?.let { clockSkewMs = it - (sentAt + receivedAt) / 2 }
            account = state
            // Hub v9: where this account stands with ads comes with the profile.
            state.profile?.ad?.let { takeAdAnswer(acct, it, gen) }
            state.profile?.let { p ->
                store.updateProfile(acct.key, p.name, p.email, p.avatarUrl)
                reloadAccounts()
            }
            updateAdAudience()
        } catch (e: CancellationException) {
            throw e
        } catch (e: SignedOutException) {
            if (gen == generation) handleSignedOut(e)
        } catch (e: Exception) {
            if (gen == generation) account = account.copy(loading = false, error = friendly(e))
        }
    }

    // ------------------------------------------------------------------ username (hub v10)

    fun clearPublicNameError() {
        if (!publicName.saving) publicName = PublicNameState()
    }

    /**
     * "Show a username instead of my ID": [name] is the username others see instead of "Host #30BB" / "Renter #9C2B";
     * "" removes it (they see the ID again). The hub checks it too (3-20 letters, numbers or _, not taken).
     */
    fun savePublicName(name: String) {
        val acct = current ?: return
        if (publicName.saving) return
        val text = name.trim()
        if (text.isNotEmpty()) PublicName.problem(text)?.let {
            publicName = PublicNameState(error = it)
            return
        }
        val gen = generation
        publicName = PublicNameState(saving = true)
        viewModelScope.launch {
            try {
                val r = hub.rpc("set_public_name", JSONObject().put("p_name", text), acct) as? JSONObject
                if (gen != generation) return@launch
                val saved = r?.let { Profile.parse(it) }
                val newName = if (saved?.hasPublicName == true) saved.publicName else text.ifEmpty { null }
                val old = account.profile ?: saved
                if (old != null) account = account.copy(profile = old.copy(publicName = newName, hasPublicName = true))
                publicName = PublicNameState()
                say(if (newName == null) "Done. Others see your ID again." else "Saved. Others now see you as $newName.")
            } catch (e: CancellationException) {
                throw e
            } catch (e: SignedOutException) {
                if (gen == generation) handleSignedOut(e)
            } catch (e: HubNeedsUpdateException) {
                if (gen == generation) publicName = PublicNameState(error = "The hub needs an update before you can show a username.")
            } catch (e: Exception) {
                if (gen == generation) publicName = PublicNameState(error = publicNameError(e))
            }
        }
    }

    // ------------------------------------------------------------------ history

    fun refreshHistory() {
        val acct = current ?: return
        if (historyJob?.isActive == true) return
        val gen = generation
        historyJob = viewModelScope.launch {
            history = history.copy(loading = true)
            val mineCall = async {
                attempt { hub.rpc("market_activity", JSONObject().put("p_limit", 100).put("p_mine", true), acct) }
            }
            val allCall = async { attempt { hub.rpc("market_activity", JSONObject().put("p_limit", 100), acct) } }
            val ledgerCall = async { attempt { hub.rpc("list_ledger", JSONObject().put("p_limit", 500), acct) } }
            val mineResult = mineCall.await()
            val allResult = allCall.await()
            val ledgerResult = ledgerCall.await()
            if (gen != generation) return@launch
            // Hubs before v4b do not know p_mine: then my rows come from everyone's list (mine = true).
            val mineOld = mineResult.exceptionOrNull() is HubNeedsUpdateException
            val failures = listOfNotNull(if (mineOld) null else mineResult.exceptionOrNull(), allResult.exceptionOrNull(), ledgerResult.exceptionOrNull())
            failures.filterIsInstance<SignedOutException>().firstOrNull()?.let {
                handleSignedOut(it)
                return@launch
            }
            val error = failures.firstOrNull { it !is HubNeedsUpdateException }?.let { friendly(it) }
            val all = (allResult.getOrNull() as? JSONObject)?.let { MarketActivity.parse(it) }
            val mine = if (mineOld) {
                all?.let { a -> MarketActivity(a.now, a.renting.filter { it.mine }, a.history.filter { it.mine }) }
            } else {
                (mineResult.getOrNull() as? JSONObject)?.let { MarketActivity.parse(it) }
            }
            val ledger = if (ledgerResult.isSuccess) LedgerEntry.group(LedgerEntry.parseList(ledgerResult.getOrNull())) else null
            history = HistoryState(
                loading = false,
                mineNow = mine?.renting ?: history.mineNow,
                mineFinished = mine?.history ?: history.mineFinished,
                finished = all?.history ?: history.finished,
                finishedNeedsUpdate = allResult.exceptionOrNull() is HubNeedsUpdateException,
                credits = ledger ?: history.credits,
                creditsNeedUpdate = ledgerResult.exceptionOrNull() is HubNeedsUpdateException,
                error = error,
                updatedAt = if (error == null) System.currentTimeMillis() else history.updatedAt,
            )
        }
    }

    // ------------------------------------------------------------------ Bonus-hours requests (I am the host)

    /** Yes or no to someone who asked to use my computer with Bonus hours. One answer at a time. */
    fun answerRequest(rentalId: String, accept: Boolean) {
        val acct = current ?: return
        if (actions.answering != null) return
        // View only: this version can't take a new rental (the Yes button is off too). Saying no still works.
        if (accept && tooOldToRentShare) {
            say(TOO_OLD_TO_ANSWER)
            return
        }
        val gen = generation
        actions = actions.copy(answering = rentalId)
        viewModelScope.launch {
            var answered = false
            try {
                val r = hub.rpc("answer_rental_request", JSONObject().put("p_rental", rentalId).put("p_accept", accept), acct) as? JSONObject
                answered = true
                say(
                    when (r?.str("state")) {
                        "starting", "active" -> "You said yes. They can use your computer now."
                        "denied" -> if (accept) "Too late: this request ran out of time." else "You said no."
                        else -> if (accept) "You said yes." else "You said no."
                    },
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: SignedOutException) {
                if (gen == generation) handleSignedOut(e)
                return@launch
            } catch (e: Exception) {
                // e.g. already answered or ran out of time: the refresh below shows what is true now. A version that
                // can't share any more did not answer: its request stays on screen.
                answered = e !is HubOfflineException && e !is TooOldToRentShareException
                say(if (e is HubNeedsUpdateException) "The hub needs an update before you can answer requests." else friendly(e))
            } finally {
                if (gen == generation) actions = actions.copy(answering = null)
            }
            if (gen != generation) return@launch
            if (answered) {
                // Hide the card right away; the refresh confirms it.
                val overview = account.overview
                if (overview != null) {
                    account = account.copy(overview = overview.copy(requests = overview.requests?.filter { it.rentalId != rentalId }))
                }
            }
            refreshAccount()
            refreshMarket()
            if (history.updatedAt != null) refreshHistory()
        }
    }

    // ------------------------------------------------------------------ ads

    fun showPrivacyOptions(activity: Activity) {
        ads.consent.showPrivacyOptions(activity, ::say)
    }

    private val legacyAds: Boolean get() = ad == null && account.profile?.ad == null && (hubInfo?.hub ?: 0) in 1..8

    private val adAudience: RewardedAds.Audience?
        get() = account.profile?.let { RewardedAds.audienceFor(it, termsVersion, legacyAds) }

    val adRestriction: String?
        get() = when {
            tooOldToRentShare -> TOO_OLD_FOR_ADS
            BuildConfig.DEBUG && !hubConfig.isLocal -> "Test ads only work with the local test hub. Switch hubs in Developer."
            account.profile?.ad?.blocksAccount == true -> "Ads are off for this account."
            account.profile != null && adAudience == null -> "Refresh your Wallet to check your ad settings."
            else -> null
        }

    private val canUseAds: Boolean
        get() = account.profile != null && adRestriction == null && blocked == null && outOfSupport == null

    private fun updateAdAudience() {
        ads.setAudience(if (canUseAds) adAudience else null)
    }

    /** Only known pre-v9 hubs use next_ad_at. Null means the Wallet needs an ad_status answer. */
    fun legacyAdWaitMs(phoneNow: Long = System.currentTimeMillis()): Long? {
        if (!legacyAds) return null
        val next = account.profile?.nextAdAt ?: return 0
        return (next - (phoneNow + clockSkewMs)).coerceAtLeast(0)
    }

    /**
     * A new answer about ads: remembered with the moment it came (for the timers), the hub is asked again when its
     * timer ends (ads are never assumed to be allowed again), and a blocked account gets the full-screen notice.
     */
    private fun takeAdAnswer(acct: Account, state: AdState, gen: Int) {
        if (gen != generation || acct.key != current?.key) return
        // After a warning the hub only says "wait" (cooldown_active): the warning stays on screen until its timer ends.
        val answer = AdAnswer.next(ad, state, SystemClock.elapsedRealtime())
        val shown = answer.state
        ad = answer
        adTimerJob?.cancel()
        if (shown.blocksAccount) {
            debug("ads: account blocked (${shown.status})")
            blocked = BlockNotice(shown.notice ?: "This account can't use FastCompute.", connection = false, canSignOut = true)
            ads.setAudience(null)
            return
        }
        val seconds = shown.retryAfterSeconds
        if (shown.waits && seconds != null) {
            adTimerJob = viewModelScope.launch {
                delay(seconds * 1000 + 500)
                if (gen == generation) refreshAdStatus()
            }
        }
    }

    /** Asks the hub where this account stands with ads (nothing is paid). Not on hubs before v9. */
    fun refreshAdStatus(reportError: Boolean = false) {
        val acct = current ?: return
        if (!canUseAds || adAskJob?.isActive == true || actions.claiming || adChecking) return
        val gen = generation
        adAskJob = viewModelScope.launch { askAdStatus(acct, gen, reportError) }
    }

    /**
     * Hub v14: "Still here?" answered with Keep going. The question is asked of the hub first (ad_status), so the hub
     * knows when it was shown; then ads go on for another 3 hours.
     */
    fun keepGoing() {
        val acct = current ?: return
        if (adAskJob?.isActive == true || actions.claiming || adChecking) return
        adRestriction?.let { say(it); return }
        val gen = generation
        adAskJob = viewModelScope.launch {
            try {
                val r = hub.rpc("ad_keep_going", account = acct) as? JSONObject ?: throw HubException("The hub sent an empty answer.")
                val state = AdState.parse(r) ?: throw HubException("The hub sent an empty answer.")
                takeAdAnswer(acct, state, gen)
            } catch (e: CancellationException) {
                throw e
            } catch (e: SignedOutException) {
                if (gen == generation) handleSignedOut(e)
            } catch (e: Exception) {
                if (gen == generation) say(friendly(e))
            }
        }
    }

    /** An unavailable ad_status (including a hub mid-update) must never authorize a client claim. */
    private suspend fun askAdStatus(acct: Account, gen: Int, reportError: Boolean = false): AdState? = try {
        val state = hub.adStatus(acct)
        debug("ads: ${state.status}" + (state.retryAfterSeconds?.let { " (${it}s)" } ?: "") + if (state.ssv == true) " [SSV enabled]" else "")
        takeAdAnswer(acct, state, gen)
        state
    } catch (e: CancellationException) {
        throw e
    } catch (e: SignedOutException) {
        if (gen == generation) handleSignedOut(e)
        null
    } catch (e: HubException) {
        debug("ad_status: ${e.javaClass.simpleName} (${e.status})")
        if (reportError && gen == generation) {
            if (ad?.state?.allowed == true) ad = null
            say(friendly(e))
        }
        null
    }

    fun watchAd(activity: Activity) {
        val acct = current ?: return
        if (account.profile == null) return
        if (actions.claiming || adChecking || adAskJob?.isActive == true) return
        adRestriction?.let { say(it); return }
        legacyAdWaitMs()?.let { wait ->
            if (wait == 0L) showAd(activity, acct, before = null)
            return
        }
        // Ask first, and only show the ad when the hub says "allowed".
        val gen = generation
        adAskJob = viewModelScope.launch {
            val state = askAdStatus(acct, gen, reportError = true) ?: return@launch
            if (gen != generation || activity.isFinishing || activity.isDestroyed) return@launch
            if (state.allowed) showAd(activity, acct, state)
        }
    }

    private fun showAd(activity: Activity, acct: Account, before: AdState?) {
        val profile = account.profile ?: return
        if (acct.key != current?.key || blocked != null || outOfSupport != null) return
        adRestriction?.let { say(it); return }
        val ssv = if (legacyAds) false else before?.serverVerificationForAd(profile.ad)
        if (ssv == null || (ssv && profile.id.isNullOrBlank())) {
            say("Can't verify ad rewards right now. Refresh your Wallet and try again.")
            return
        }
        when (ads.status) {
            RewardedAds.Status.Ready -> {
                val gen = generation
                val reward = AdReward(waitForClose = ssv) {
                    if (ssv) {
                        if (gen == generation) awaitVerifiedReward(acct, before)
                    } else {
                        rewardEarned(acct)
                    }
                }
                val shown = ads.show(activity, profile.id, reward::onReward, reward::onClosed)
                if (!shown) say("Getting an ad ready. Try again in a moment.")
            }
            RewardedAds.Status.Failed, RewardedAds.Status.Idle -> {
                ads.preload()
                say("Getting an ad ready. Try again in a moment.")
            }
            else -> Unit
        }
    }

    /** SSV or "pending": the hub handles payment. Never infer a reward from unrelated income or a cooldown. */
    private fun awaitVerifiedReward(acct: Account, before: AdState?) {
        if (acct.key != current?.key) return
        adCheckJob?.cancel()
        val gen = generation
        adChecking = true
        adCheckJob = viewModelScope.launch {
            var message: String? = null
            try {
                val start = SystemClock.elapsedRealtime()
                while (message == null && SystemClock.elapsedRealtime() - start + 3_000 <= 20_000) {
                    delay(3_000)
                    if (gen != generation) return@launch
                    val state = askAdStatus(acct, gen) ?: continue
                    if (state.blocksAccount || state.status == AdState.BANNED_6H || state.status == AdState.WARNING) break
                    message = state.recordedAdMessage(before)
                }
                if (gen != generation) return@launch
                say(message ?: UNCONFIRMED_AD)
            } finally {
                if (gen == generation) adChecking = false
            }
            if (gen == generation) {
                refreshAccount()
                if (history.updatedAt != null) refreshHistory()
            }
        }
    }

    /** AdMob says the ad was watched: only now may the hub be asked for credits (kept until it says yes). */
    private fun rewardEarned(acct: Account) {
        store.setPendingAdReward(acct.key, System.currentTimeMillis())
        claimAdReward(acct, retry = false)
    }

    /** A reward that could not reach the hub (offline) is asked for again, for up to an hour. */
    private fun retryPendingAdReward(acct: Account) {
        val at = store.get(acct.key)?.pendingAdRewardAt ?: return
        if (System.currentTimeMillis() - at > 60 * 60_000L) {
            store.setPendingAdReward(acct.key, null)
            return
        }
        claimAdReward(acct, retry = true)
    }

    private fun claimAdReward(acct: Account, retry: Boolean) {
        if (acct.key != current?.key || !canUseAds) return
        if (!claiming.add(acct.key)) return
        val gen = generation
        actions = actions.copy(claiming = true)
        viewModelScope.launch {
            // Only refresh afterwards when the hub answered: refreshing while offline would ask again and again.
            var answered = false
            var checkLater = false
            var before = ad?.state
            try {
                // A saved offline reward may outlive a change of policy or a payment whose response was lost.
                if (retry && !legacyAds) {
                    before = askAdStatus(acct, gen) ?: return@launch
                    if (gen != generation || !canUseAds) return@launch
                }
                val claim = hub.claimAdRewardIfAllowed(acct, before, account.profile?.ad, legacyAds)
                if (claim == null) {
                    if (before?.ssv == true || before?.allowed == false) store.setPendingAdReward(acct.key, null)
                    if (!retry) say(UNCONFIRMED_AD)
                    return@launch
                }
                answered = true
                store.setPendingAdReward(acct.key, null)
                val here = gen == generation
                val profile = account.profile
                if (here && profile != null) {
                    account = account.copy(
                        profile = profile.copy(
                            creditsMicro = claim.creditsMicro ?: profile.creditsMicro,
                            nextAdAt = claim.nextAdAt ?: profile.nextAdAt,
                        ),
                    )
                }
                // Hub v9: the answer says where this account stands now (a timer, a pause, a block...).
                val state = claim.state
                if (state != null && here) takeAdAnswer(acct, state, gen)
                checkLater = here && state?.status == AdState.PENDING
                claim.walletMessage(retry, if (here) null else acct.displayName)?.let(::say)
            } catch (e: CancellationException) {
                throw e
            } catch (e: HubOfflineException) {
                if (!retry) say("No internet right now. We'll check your reward when you're back online.")
            } catch (e: SignedOutException) {
                store.setPendingAdReward(acct.key, null)
                handleSignedOut(e)
            } catch (e: Exception) {
                // The hub answered "no" (or needs an update): asking again would not help.
                answered = true
                store.setPendingAdReward(acct.key, null)
                say(if (e is HubNeedsUpdateException) "The hub needs an update before ads can give credits." else friendly(e))
            } finally {
                claiming.remove(acct.key)
                if (gen == generation) actions = actions.copy(claiming = false)
            }
            if (checkLater && gen == generation) {
                awaitVerifiedReward(acct, before)
            } else if (answered && gen == generation) {
                refreshAccount()
                if (history.updatedAt != null) refreshHistory()
            }
        }
    }

    override fun onCleared() {
        ads.setAudience(null)
        hub.onBlocked = null
        hub.onOutOfSupport = null
        hub.onTooOldToRentShare = null
        hub.onStatus = null
        loopback?.close()
        super.onCleared()
    }

    companion object {
        private const val TAG = "FastCompute"
        /** After a sign-in, how long the app stays awake at most while the browser is still in front. */
        private const val KEEP_AWAKE_AFTER_SIGN_IN_MS = 90_000L

        /**
         * View only (older than the hub's active_min): the banner at the top, why a Bonus-hours request can't be
         * accepted (the hub still takes a no), and why the Wallet's ad button is off (the hub pays nothing for it).
         */
        const val TOO_OLD_TEXT = "This version can't rent, share or earn from ads any more. Update to use them again."
        const val TOO_OLD_TO_ANSWER = "Update FastCompute to say yes. You can still say no."
        const val TOO_OLD_FOR_ADS = "Update FastCompute to earn credits from ads."

        /** What the market shows: whole PCs, graphics cards and storage ("Share a part" is gone from the PC app). */
        private val SHARE_TYPES = listOf(Kinds.MINIPC to "pc", Kinds.GPU to "pc", Kinds.STORAGE to "pc")

        private suspend fun <T> attempt(block: suspend () -> T): Result<T> = try {
            Result.success(block())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }

        /** The hub's own words for a refused username ("That username is taken..."), unless they are database words. */
        fun publicNameError(e: Throwable): String {
            if (e is OutOfSupportException || e is TooOldToRentShareException) return friendly(e)
            val said = (e as? HubException)?.takeIf { it.status in 400..499 && it.code?.startsWith("PGRST") != true }?.detail?.trim()
            val technical = Regex("violates|constraint|function|permission denied|relation|column|syntax|null value|duplicate key", RegexOption.IGNORE_CASE)
            return said?.takeIf { it.isNotEmpty() && it.length <= 200 && !technical.containsMatchIn(it) } ?: friendly(e)
        }

        /** Why "Delete my account" did not work. Offline can't say "nothing was deleted": the hub's OK may be what got lost. */
        fun deleteAccountError(e: Throwable): String = when (e) {
            is HubNeedsUpdateException -> "This needs an online update first, so nothing was deleted."
            is HubOfflineException -> "No internet right now. Please try again when you are back online."
            else -> publicNameError(e)
        }

        fun friendly(e: Throwable): String {
            if (BuildConfig.DEBUG) (e as? HubException)?.detail?.let { Log.d(TAG, "the hub said: $it") }
            return when (e) {
                is HubNeedsUpdateException -> "The hub needs an update."
                is TooOldToRentShareException -> TOO_OLD_TEXT
                is HubException, is SignInException -> e.message ?: "Something went wrong. Please try again."
                is IOException -> "Can't reach the FastCompute hub. Check your internet connection."
                else -> "Something went wrong. Please try again."
            }
        }
    }
}
