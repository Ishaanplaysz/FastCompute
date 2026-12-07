package com.fastcompute.app.data

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject

/** One signed-in account on this phone. Tokens only live in app-private storage (never backed up). */
data class Account(
    val hubUrl: String,
    val userId: String,
    val accessToken: String,
    val refreshToken: String,
    /** When the access token expires (milliseconds since 1970). */
    val expiresAtMs: Long,
    val name: String? = null,
    val email: String? = null,
    val avatarUrl: String? = null,
    val addedAtMs: Long = 0,
    /** An ad was watched to the end but the hub has not added the credits yet (ms since 1970). */
    val pendingAdRewardAt: Long? = null,
) {
    val key: String get() = keyOf(hubUrl, userId)

    /** A name to show: the profile name, else the start of the e-mail, else "Account". */
    val displayName: String
        get() = name?.trim()?.takeIf { it.isNotEmpty() }
            ?: email?.substringBefore('@')?.takeIf { it.isNotBlank() }
            ?: "Account"

    companion object {
        fun keyOf(hubUrl: String, userId: String) = "$hubUrl|$userId"
    }
}

/** Small key-value storage: SharedPreferences on the phone, a map in tests. Writes are on disk when they return. */
interface Prefs {
    fun string(key: String): String?
    fun long(key: String): Long?
    /** Writes all values at once (null removes a key). */
    fun write(values: Map<String, Any?>)
    fun clear()
}

class SharedPrefs(private val sp: SharedPreferences) : Prefs {
    override fun string(key: String): String? = sp.getString(key, null)

    override fun long(key: String): Long? = if (sp.contains(key)) sp.getLong(key, 0L) else null

    override fun write(values: Map<String, Any?>) {
        val e = sp.edit()
        for ((k, v) in values) {
            when (v) {
                null -> e.remove(k)
                is String -> e.putString(k, v)
                is Long -> e.putLong(k, v)
                is Int -> e.putInt(k, v)
                is Boolean -> e.putBoolean(k, v)
                else -> e.putString(k, v.toString())
            }
        }
        // commit (not apply): refresh tokens rotate, so the newest one must be on disk before it is used.
        e.commit()
    }

    override fun clear() {
        sp.edit().clear().commit()
    }

    companion object {
        fun of(context: Context, name: String) = SharedPrefs(context.getSharedPreferences(name, Context.MODE_PRIVATE))
    }
}

/**
 * All accounts signed in on this phone, per hub, plus which one is used now.
 * The first version of the app kept one session in the "session" preferences: it is moved in here once.
 */
class AccountStore(
    private val prefs: Prefs,
    legacy: Prefs? = null,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val accounts = LinkedHashMap<String, Account>()
    /** hub URL -> user id of the account used now. */
    private val current = LinkedHashMap<String, String>()

    init {
        load()
        if (legacy != null) migrate(legacy)
    }

    @Synchronized
    fun all(hubUrl: String): List<Account> = accounts.values.filter { it.hubUrl == hubUrl }.sortedBy { it.addedAtMs }

    @Synchronized
    fun current(hubUrl: String): Account? = current[hubUrl]?.let { accounts[Account.keyOf(hubUrl, it)] }

    @Synchronized
    fun get(key: String): Account? = accounts[key]

    /** Saves a newly signed-in account, or new tokens for an account that is already on the phone. */
    @Synchronized
    fun upsert(account: Account, makeCurrent: Boolean): Account {
        val old = accounts[account.key]
        val merged = account.copy(
            name = account.name ?: old?.name,
            email = account.email ?: old?.email,
            avatarUrl = account.avatarUrl ?: old?.avatarUrl,
            addedAtMs = old?.addedAtMs ?: account.addedAtMs.takeIf { it > 0 } ?: clock(),
            pendingAdRewardAt = account.pendingAdRewardAt ?: old?.pendingAdRewardAt,
        )
        accounts[merged.key] = merged
        if (makeCurrent) current[merged.hubUrl] = merged.userId
        save()
        return merged
    }

    /**
     * Stores rotated tokens. Returns null (and stores nothing) when the account was removed meanwhile:
     * a refresh that finishes after "Sign out" must never bring the account back.
     */
    @Synchronized
    fun updateTokens(key: String, accessToken: String, refreshToken: String, expiresAtMs: Long): Account? {
        val old = accounts[key] ?: return null
        val updated = old.copy(accessToken = accessToken, refreshToken = refreshToken, expiresAtMs = expiresAtMs)
        accounts[key] = updated
        save()
        return updated
    }

    @Synchronized
    fun updateProfile(key: String, name: String?, email: String?, avatarUrl: String?): Account? {
        val old = accounts[key] ?: return null
        val updated = old.copy(name = name ?: old.name, email = email ?: old.email, avatarUrl = avatarUrl ?: old.avatarUrl)
        if (updated == old) return old
        accounts[key] = updated
        save()
        return updated
    }

    @Synchronized
    fun setPendingAdReward(key: String, at: Long?): Account? {
        val old = accounts[key] ?: return null
        if (old.pendingAdRewardAt == at) return old
        val updated = old.copy(pendingAdRewardAt = at)
        accounts[key] = updated
        save()
        return updated
    }

    /** Uses this account from now on (null = none: the sign-in screen). */
    @Synchronized
    fun setCurrent(hubUrl: String, key: String?) {
        val account = key?.let { accounts[it] }
        if (account == null || account.hubUrl != hubUrl) current.remove(hubUrl) else current[hubUrl] = account.userId
        save()
    }

    /** Forgets an account on this phone. Returns what was stored (with the newest tokens), or null. */
    @Synchronized
    fun remove(key: String): Account? {
        val old = accounts.remove(key) ?: return null
        if (current[old.hubUrl] == old.userId) current.remove(old.hubUrl)
        save()
        return old
    }

    private fun load() {
        val text = prefs.string(KEY) ?: return
        try {
            val root = JSONObject(text)
            root.optJSONArray("accounts")?.let { list ->
                for (i in 0 until list.length()) {
                    val a = fromJson(list.optJSONObject(i) ?: continue) ?: continue
                    accounts[a.key] = a
                }
            }
            root.optJSONObject("current")?.let { cur ->
                for (hub in cur.keys()) {
                    val uid = cur.optString(hub, "")
                    if (uid.isNotEmpty() && accounts.containsKey(Account.keyOf(hub, uid))) current[hub] = uid
                }
            }
        } catch (e: Exception) {
            // Unreadable data: start with no accounts rather than crash; the user signs in again.
            accounts.clear()
            current.clear()
        }
    }

    private fun migrate(legacy: Prefs) {
        val hub = legacy.string("hub_url")
        val access = legacy.string("access_token")
        val refresh = legacy.string("refresh_token")
        val user = legacy.string("user_id")
        if (hub != null && access != null && refresh != null && user != null) {
            val key = Account.keyOf(hub, user)
            if (!accounts.containsKey(key)) {
                val a = Account(hub, user, access, refresh, legacy.long("expires_at_ms") ?: 0L, addedAtMs = clock())
                accounts[key] = a
                if (!current.containsKey(hub)) current[hub] = user
                save()
            }
        }
        if (hub != null || access != null || refresh != null || user != null) legacy.clear()
    }

    private fun save() {
        val list = JSONArray()
        for (a in accounts.values) list.put(toJson(a))
        val cur = JSONObject()
        for ((hub, uid) in current) cur.put(hub, uid)
        prefs.write(mapOf(KEY to JSONObject().put("version", 1).put("current", cur).put("accounts", list).toString()))
    }

    private fun toJson(a: Account) = JSONObject()
        .put("hub_url", a.hubUrl)
        .put("user_id", a.userId)
        .put("access_token", a.accessToken)
        .put("refresh_token", a.refreshToken)
        .put("expires_at_ms", a.expiresAtMs)
        .put("name", a.name ?: JSONObject.NULL)
        .put("email", a.email ?: JSONObject.NULL)
        .put("avatar_url", a.avatarUrl ?: JSONObject.NULL)
        .put("added_at_ms", a.addedAtMs)
        .put("pending_ad_reward_at", a.pendingAdRewardAt ?: JSONObject.NULL)

    private fun fromJson(o: JSONObject): Account? {
        val hub = o.str("hub_url") ?: return null
        val user = o.str("user_id") ?: return null
        val access = o.str("access_token") ?: return null
        val refresh = o.str("refresh_token") ?: return null
        return Account(
            hubUrl = hub,
            userId = user,
            accessToken = access,
            refreshToken = refresh,
            expiresAtMs = o.long("expires_at_ms") ?: 0L,
            name = o.str("name"),
            email = o.str("email"),
            avatarUrl = o.str("avatar_url"),
            addedAtMs = o.long("added_at_ms") ?: 0L,
            pendingAdRewardAt = o.long("pending_ad_reward_at"),
        )
    }

    companion object {
        private const val KEY = "accounts_v1"

        fun open(context: Context) = AccountStore(SharedPrefs.of(context, "accounts"), SharedPrefs.of(context, "session"))
    }
}
