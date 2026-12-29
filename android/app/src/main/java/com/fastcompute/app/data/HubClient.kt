package com.fastcompute.app.data

import com.fastcompute.app.BuildConfig
import com.fastcompute.app.auth.SignInException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder

/** [message] is shown to people (simple words); [detail] keeps the hub's own words for debug logs. */
open class HubException(message: String, val status: Int = 0, val code: String? = null, val detail: String? = null) : Exception(message)

/** The hub does not have this function (or these arguments) yet: PostgREST PGRST202 / HTTP 404. */
class HubNeedsUpdateException(val function: String) :
    HubException("The hub needs an update for this part of the app.", 404, "PGRST202")

/** Keep the hub's PC version numbers in the log, not in the phone's update instructions. */
class OutOfSupportException(detail: String?) : HubException(phoneMessage, 403, "out_of_support", detail) {
    companion object {
        val phoneMessage = "FastCompute for Android V${BuildConfig.VERSION_NAME} is out of support. Please update the phone app to keep using FastCompute."

        fun from(text: String?, hint: String?): OutOfSupportException? =
            if (hint == "out_of_support" || text?.contains("out of support") == true) OutOfSupportException(text) else null
    }
}

/**
 * Hub v15: this app version can't rent, share or earn credits from ads any more (it is older than the hub's active_min),
 * but everything else still works. [message]: the hub's words ("This version of FastCompute (V0.0.2.0) can't rent,
 * share or earn credits from ads any more. ...").
 */
class TooOldToRentShareException(message: String, status: Int = 403) : HubException(message, status, HINT, message) {
    companion object {
        const val HINT = "too_old_to_rent_share"

        // The local test hub may not pass hints on, so the hub's words count too ("can't rent ... any more").
        private val WORDS = Regex("""can['\u2019]?t rent\b[^.]*?\bany ?more""", RegexOption.IGNORE_CASE)

        fun from(text: String?, hint: String?, status: Int = 403): TooOldToRentShareException? =
            if (hint == HINT || (text != null && WORDS.containsMatchIn(text))) {
                TooOldToRentShareException(text ?: "This version of FastCompute can't rent, share or earn credits from ads any more. Please update to use them again.", status)
            } else {
                null
            }
    }
}

/** How the connection to the hub is doing, for the small light on every screen. */
enum class HubStatus { Working, Offline, Updating }

/**
 * The hub refuses this Google account ("... banned from FastCompute ...") or this internet connection
 * ("... blocked on this internet connection ..."). [message] is the hub's own words, shown as they are.
 */
class BlockedException(message: String, val connection: Boolean, val accountKey: String?) :
    HubException(message, 403, "blocked", message) {
    companion object {
        fun from(text: String?, accountKey: String?): BlockedException? = when {
            text == null -> null
            text.contains("blocked on this internet connection") -> BlockedException(text, connection = true, accountKey = accountKey)
            text.contains("banned from FastCompute") -> BlockedException(text, connection = false, accountKey = accountKey)
            else -> null
        }
    }
}

/** The hub could not be reached (no internet, hub down). Nothing was lost; try again later. */
class HubOfflineException : HubException("Can't reach the FastCompute hub. Check your internet connection.")

/** This account's session is gone: it was removed from the phone and has to sign in again. */
class SignedOutException(val accountKey: String?, val accountName: String? = null) :
    HubException("Please sign in again.", 401)

/**
 * Talks to the FastCompute hub: Supabase Auth for sign-in and PostgREST for the database functions
 * (POST {hub}/rest/v1/rpc/{function}). The local test hub (hub-local/server.js) speaks the same HTTP shape.
 *
 * Every call runs for one account. Tokens are refreshed per account, one refresh at a time per account
 * (refresh tokens rotate: each one works once), and the newest tokens are stored before they are used.
 */
class HubClient(private val configProvider: () -> HubConfig, val store: AccountStore) {
    private val locks = HashMap<String, Mutex>()

    /** Told about every banned-account or blocked-connection answer (on the calling thread). */
    @Volatile
    var onBlocked: ((BlockedException) -> Unit)? = null

    /** Told when the hub says this app version is out of support (on the calling thread). */
    @Volatile
    var onOutOfSupport: ((OutOfSupportException) -> Unit)? = null

    /** Told when the hub says this app version can't rent or share any more (hub v15; on the calling thread). */
    @Volatile
    var onTooOldToRentShare: ((TooOldToRentShareException) -> Unit)? = null

    /** Told after every hub answer (or failure to reach it): Working, Offline or Updating. */
    @Volatile
    var onStatus: ((HubStatus) -> Unit)? = null

    val config: HubConfig get() = configProvider()

    /** What the hub says about itself (works signed out). Throws HubOfflineException / HubNeedsUpdateException / HubException. */
    suspend fun hubInfo(): HubInfo = withContext(Dispatchers.IO) {
        val cfg = config
        val res = call { Http.post("${cfg.url}/rest/v1/rpc/hub_info", "{}", JSON, headers(cfg.url)) }
        val json = try {
            Json.parse(res.body) as? JSONObject
        } catch (e: Exception) {
            null
        }
        if (res.status in 200..299 && json != null) {
            onStatus?.invoke(HubStatus.Working)
            return@withContext HubInfo.parse(json)
        }
        if (json?.str("code") == "PGRST202" || res.status == 404) {
            onStatus?.invoke(HubStatus.Updating)
            throw HubNeedsUpdateException("hub_info")
        }
        busy(res.status)?.let { throw it }
        throw HubException("The FastCompute hub could not do that right now. Please try again.", res.status, json?.str("code"), errorMessage(json))
    }

    fun currentAccount(): Account? = store.current(config.url)

    fun accounts(): List<Account> = store.all(config.url)

    private fun lockFor(key: String): Mutex = synchronized(locks) { locks.getOrPut(key) { Mutex() } }

    /** Local test hub only (debug builds): sign in with just a name. The account is saved, not selected. */
    suspend fun devLogin(name: String): Account = withContext(Dispatchers.IO) {
        val cfg = config
        if (!cfg.isLocal) throw HubException("Test login only works with the local test hub.")
        val res = call { Http.post("${cfg.url}/auth/v1/dev-login", JSONObject().put("name", name).toString(), JSON, headers(cfg.url)) }
        saveNewSession(cfg.url, res)
    }

    /** Exchanges a Google ID token for a hub session. Supabase gets the RAW nonce (Google got its SHA-256). */
    suspend fun signInWithGoogle(idToken: String, rawNonce: String): Account = withContext(Dispatchers.IO) {
        val cfg = config
        val body = JSONObject().put("provider", "google").put("id_token", idToken).put("nonce", rawNonce)
        val res = call { Http.post("${cfg.url}/auth/v1/token?grant_type=id_token", body.toString(), JSON, headers(cfg.url)) }
        try {
            saveNewSession(cfg.url, res)
        } catch (e: HubException) {
            // e.g. "Unacceptable audience in id_token": keep the hub's words for the log, show simple ones.
            if (e.status !in 400..499) throw e
            throw SignInException("The FastCompute hub did not accept this sign-in. Please try again.", e.message)
        }
    }

    /**
     * Removes the account from the phone right away. Returns the stored account with its newest tokens
     * (pass it to [endSession]), or null if it was not on the phone.
     */
    suspend fun forget(account: Account): Account? = lockFor(account.key).withLock { store.remove(account.key) }

    /**
     * Deletes [account] on the hub for good. The phone forgets it only after the hub's OK; after any other answer this
     * throws and the account stays.
     */
    suspend fun deleteMyAccount(account: Account) {
        val answer = rpc("delete_my_account", account = account) as? JSONObject
        if (answer?.bool("ok") != true) throw HubException("Your account was not deleted. Please try again.", detail = errorMessage(answer))
        forget(account)
    }

    /**
     * Best effort: ends this phone's session on the hub. scope=local signs out only this phone; GoTrue's default
     * (global) would also sign the user out of FastCompute on their PC.
     */
    suspend fun endSession(account: Account) {
        withContext(Dispatchers.IO) {
            try {
                var access = account.accessToken
                if (account.expiresAtMs - System.currentTimeMillis() < 30_000) {
                    // An expired access token can't sign out; get a fresh one first (it is not stored anywhere).
                    val body = JSONObject().put("refresh_token", account.refreshToken).toString()
                    val res = Http.post("${account.hubUrl}/auth/v1/token?grant_type=refresh_token", body, JSON, headers(account.hubUrl))
                    if (res.status in 200..299) (Json.parse(res.body) as? JSONObject)?.str("access_token")?.let { access = it }
                }
                Http.post("${account.hubUrl}/auth/v1/logout?scope=local", "{}", JSON, headers(account.hubUrl, access))
            } catch (_: Exception) {
                // The phone has forgotten the account; that is what matters.
            }
            Unit
        }
    }

    /**
     * Calls a hub function with named arguments as [account] (default: the account used now).
     * Returns a JSONObject, JSONArray, a plain value or null.
     */
    suspend fun rpc(function: String, args: JSONObject = JSONObject(), account: Account? = null): Any? = withContext(Dispatchers.IO) {
        var a = (account?.let { store.get(it.key) } ?: if (account == null) currentAccount() else null)
            ?: throw SignedOutException(account?.key, account?.displayName)
        if (a.expiresAtMs - System.currentTimeMillis() < 60_000) a = refresh(a)
        var res = postRpc(function, args, a)
        if (res.status == 401) {
            a = refresh(a, force = true)
            res = postRpc(function, args, a)
            if (res.status == 401) {
                store.remove(a.key)
                throw SignedOutException(a.key, a.displayName)
            }
        }
        val json = try {
            Json.parse(res.body)
        } catch (e: Exception) {
            null
        }
        if (res.status in 200..299) {
            onStatus?.invoke(HubStatus.Working)
            return@withContext if (json == JSONObject.NULL) null else json
        }
        val err = json as? JSONObject
        val code = err?.str("code")
        // This app version is too old for the hub: the app shows "Please update FastCompute" and nothing else.
        OutOfSupportException.from(errorMessage(err), err?.str("hint"))?.let {
            onOutOfSupport?.invoke(it)
            throw it
        }
        // Old enough to be "view only": no renting or sharing, but the rest of the app keeps working.
        TooOldToRentShareException.from(errorMessage(err), err?.str("hint"), res.status)?.let {
            onStatus?.invoke(HubStatus.Working) // the hub answered (it just said no)
            onTooOldToRentShare?.invoke(it)
            throw it
        }
        // Banned account or blocked connection: the app shows the hub's words on a screen of their own.
        BlockedException.from(errorMessage(err), a.key)?.let {
            onBlocked?.invoke(it)
            throw it
        }
        if (code == "PGRST202" || res.status == 404) {
            // "Could not find the function": the hub is being updated right now.
            onStatus?.invoke(HubStatus.Updating)
            throw HubNeedsUpdateException(function)
        }
        busy(res.status)?.let { throw it }
        onStatus?.invoke(HubStatus.Working) // the hub answered (it just said no)
        // Database words ("permission denied for function ...") mean nothing to people: say it simply.
        throw HubException("The FastCompute hub could not do that right now. Please try again.", res.status, code, errorMessage(err))
    }

    private fun postRpc(function: String, args: JSONObject, a: Account): HttpResult = call {
        val fn = URLEncoder.encode(function, "UTF-8")
        Http.post("${a.hubUrl}/rest/v1/rpc/$fn", args.toString(), JSON, headers(a.hubUrl, a.accessToken))
    }

    private suspend fun refresh(old: Account, force: Boolean = false): Account = lockFor(old.key).withLock {
        val latest = store.get(old.key) ?: throw SignedOutException(old.key, old.displayName)
        val fresh = latest.expiresAtMs - System.currentTimeMillis() > 60_000
        // Another call refreshed while this one waited for the lock: use its tokens (never reuse a refresh token).
        if (fresh && (latest.accessToken != old.accessToken || !force)) return@withLock latest
        val body = JSONObject().put("refresh_token", latest.refreshToken).toString()
        val res = call { Http.post("${latest.hubUrl}/auth/v1/token?grant_type=refresh_token", body, JSON, headers(latest.hubUrl)) }
        if (res.status == 400 || res.status == 401 || res.status == 403) {
            store.remove(latest.key)
            throw SignedOutException(latest.key, latest.displayName)
        }
        val s = parseSession(res)
        store.updateTokens(latest.key, s.access, s.refresh, s.expiresAtMs) ?: run {
            // Signed out while this refresh was running: end the new session too, then stop.
            endSession(latest.copy(accessToken = s.access, refreshToken = s.refresh, expiresAtMs = s.expiresAtMs))
            throw SignedOutException(latest.key, latest.displayName)
        }
    }

    private class NewSession(val access: String, val refresh: String, val expiresAtMs: Long, val userId: String)

    private fun parseSession(res: HttpResult): NewSession {
        busy(res.status)?.let { throw it }
        val json = try {
            Json.parse(res.body) as? JSONObject
        } catch (e: Exception) {
            null
        }
        if (res.status !in 200..299 || json == null) {
            BlockedException.from(errorMessage(json), null)?.let {
                onBlocked?.invoke(it)
                throw it
            }
            throw HubException(errorMessage(json) ?: "Sign-in did not work. Please try again.", res.status, json?.str("code"))
        }
        val access = json.str("access_token") ?: throw HubException("The hub did not send a session.")
        val refresh = json.str("refresh_token") ?: access
        val userId = json.obj("user")?.str("id") ?: throw HubException("The hub did not send a user.")
        val expiresAt = json.long("expires_at")?.let { it * 1000 }
            ?: (System.currentTimeMillis() + (json.long("expires_in") ?: 3600L) * 1000)
        return NewSession(access, refresh, expiresAt, userId)
    }

    private suspend fun saveNewSession(hubUrl: String, res: HttpResult): Account {
        val s = parseSession(res)
        // Same lock as refresh: signing in again must not be overwritten by a refresh running for this account.
        return lockFor(Account.keyOf(hubUrl, s.userId)).withLock {
            store.upsert(Account(hubUrl, s.userId, s.access, s.refresh, s.expiresAtMs), makeCurrent = false)
        }
    }

    private inline fun <T> call(block: () -> T): T = try {
        block()
    } catch (e: IOException) {
        onStatus?.invoke(HubStatus.Offline)
        throw HubOfflineException()
    }

    private fun headers(hubUrl: String, accessToken: String? = null): Map<String, String> {
        val cfg = config
        val h = linkedMapOf("apikey" to if (hubUrl == cfg.url) cfg.apiKey else HubSettings.keyFor(hubUrl))
        if (accessToken != null) h["Authorization"] = "Bearer $accessToken"
        // Every hub request says which app it is: the hub refuses app versions it no longer serves.
        h["x-fastcompute-version"] = BuildConfig.HUB_VERSION
        h["x-fastcompute-platform"] = "phone"
        return h
    }

    companion object {
        private const val JSON = "application/json"

        /** The hub is down or too busy (HTTP 5xx, 429): a short, calm message instead of its technical one. */
        fun busy(status: Int): HubException? =
            if (status == 429 || status >= 500) HubException("The FastCompute hub is busy right now. Please try again in a minute.", status) else null

        fun errorMessage(err: JSONObject?): String? {
            if (err == null) return null
            for (key in listOf("message", "msg", "error_description", "error")) {
                val v = err.str(key)
                if (!v.isNullOrBlank()) return v
            }
            return null
        }
    }
}
