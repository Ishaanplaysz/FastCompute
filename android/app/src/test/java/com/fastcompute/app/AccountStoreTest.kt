package com.fastcompute.app

import com.fastcompute.app.data.Account
import com.fastcompute.app.data.AccountStore
import com.fastcompute.app.data.Prefs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Prefs in memory (the phone uses SharedPreferences). */
class MemPrefs(initial: Map<String, Any?> = emptyMap()) : Prefs {
    val map = LinkedHashMap<String, Any?>(initial)

    override fun string(key: String): String? = map[key] as? String

    override fun long(key: String): Long? = map[key] as? Long

    override fun write(values: Map<String, Any?>) {
        for ((k, v) in values) if (v == null) map.remove(k) else map[k] = v
    }

    override fun clear() = map.clear()
}

class AccountStoreTest {
    private val hub = "https://hub.example"
    private var clock = 1_000L

    private fun store(prefs: Prefs, legacy: Prefs? = null) = AccountStore(prefs, legacy) { clock++ }

    private fun account(user: String, name: String? = null, hubUrl: String = hub) =
        Account(hubUrl, user, "access-$user", "refresh-$user", 9_999_999_999_999L, name = name)

    @Test
    fun theOldSingleSessionMovesInOnce() {
        val legacy = MemPrefs(
            mapOf(
                "hub_url" to hub,
                "access_token" to "a0",
                "refresh_token" to "r0",
                "user_id" to "u1",
                "expires_at_ms" to 123L,
            ),
        )
        val prefs = MemPrefs()
        val s = store(prefs, legacy)
        val a = s.current(hub)!!
        assertEquals("u1", a.userId)
        assertEquals("a0", a.accessToken)
        assertEquals("r0", a.refreshToken)
        assertEquals(123L, a.expiresAtMs)
        assertTrue("the old session is cleared", legacy.map.isEmpty())

        // Opening again reads the new store; the old one is not moved twice.
        val again = store(prefs, legacy)
        assertEquals(listOf("u1"), again.all(hub).map { it.userId })
        assertEquals("r0", again.current(hub)!!.refreshToken)
    }

    @Test
    fun migrationNeverOverwritesNewerTokensOrTheCurrentAccount() {
        val prefs = MemPrefs()
        store(prefs).apply {
            upsert(account("u2", "Ben"), makeCurrent = true)
            upsert(account("u1", "Alice").copy(refreshToken = "newer"), makeCurrent = false)
        }
        val legacy = MemPrefs(mapOf("hub_url" to hub, "access_token" to "a0", "refresh_token" to "old", "user_id" to "u1"))
        val s = store(prefs, legacy)
        assertEquals("newer", s.get(Account.keyOf(hub, "u1"))!!.refreshToken)
        assertEquals("u2", s.current(hub)!!.userId)
        assertTrue(legacy.map.isEmpty())
    }

    @Test
    fun rotatedRefreshTokensAreStoredAtOnce() {
        val prefs = MemPrefs()
        val s = store(prefs)
        val a = s.upsert(account("u1"), makeCurrent = true)
        s.updateTokens(a.key, "a2", "r2", 5_000L)
        s.updateTokens(a.key, "a3", "r3", 6_000L)
        // A new store (like after the app was killed) reads the newest token, never an old one.
        val reopened = store(prefs).get(a.key)!!
        assertEquals("a3", reopened.accessToken)
        assertEquals("r3", reopened.refreshToken)
        assertEquals(6_000L, reopened.expiresAtMs)
    }

    @Test
    fun aRefreshThatFinishesAfterSignOutDoesNotBringTheAccountBack() {
        val s = store(MemPrefs())
        val a = s.upsert(account("u1"), makeCurrent = true)
        assertNotNull(s.remove(a.key))
        assertNull(s.updateTokens(a.key, "late", "late", 1L))
        assertNull(s.get(a.key))
        assertNull(s.current(hub))
        assertNull(s.setPendingAdReward(a.key, 5L))
        assertNull(s.updateProfile(a.key, "Alice", null, null))
    }

    @Test
    fun severalAccountsSwitchAndRemove() {
        val prefs = MemPrefs()
        val s = store(prefs)
        val alice = s.upsert(account("u1", "Alice"), makeCurrent = true)
        val ben = s.upsert(account("u2", "Ben"), makeCurrent = false)
        s.upsert(account("u3", "Other hub", hubUrl = "http://10.0.2.2:8799"), makeCurrent = true)
        assertEquals(listOf("Alice", "Ben"), s.all(hub).map { it.displayName })
        assertEquals(alice.key, s.current(hub)!!.key)

        s.setCurrent(hub, ben.key)
        assertEquals(ben.key, store(prefs).current(hub)!!.key)
        // Another hub's account can't be used here.
        s.setCurrent(hub, Account.keyOf("http://10.0.2.2:8799", "u3"))
        assertNull(s.current(hub))

        s.setCurrent(hub, ben.key)
        s.remove(ben.key)
        assertNull(s.current(hub))
        assertEquals(listOf("Alice"), s.all(hub).map { it.displayName })
        assertEquals("u3", s.current("http://10.0.2.2:8799")!!.userId)
    }

    @Test
    fun signingInAgainKeepsTheNameAndTheOrder() {
        val s = store(MemPrefs())
        val first = s.upsert(account("u1", "Alice").copy(email = "alice@example.com"), makeCurrent = true)
        s.upsert(account("u2", "Ben"), makeCurrent = false)
        val again = s.upsert(account("u1").copy(accessToken = "fresh", refreshToken = "fresh-r"), makeCurrent = true)
        assertEquals("Alice", again.name)
        assertEquals("alice@example.com", again.email)
        assertEquals(first.addedAtMs, again.addedAtMs)
        assertEquals("fresh-r", s.get(first.key)!!.refreshToken)
        assertEquals(listOf("u1", "u2"), s.all(hub).map { it.userId })
    }

    @Test
    fun pendingAdRewardsAndProfilesAreKept() {
        val prefs = MemPrefs()
        val s = store(prefs)
        val a = s.upsert(account("u1"), makeCurrent = true)
        assertEquals("Account", a.displayName)
        s.setPendingAdReward(a.key, 42L)
        s.updateProfile(a.key, null, "alice@example.com", "https://example.com/a.png")
        val reopened = store(prefs).get(a.key)!!
        assertEquals(42L, reopened.pendingAdRewardAt)
        assertEquals("alice", reopened.displayName)
        assertEquals("https://example.com/a.png", reopened.avatarUrl)
        s.setPendingAdReward(a.key, null)
        assertNull(store(prefs).get(a.key)!!.pendingAdRewardAt)
    }

    @Test
    fun unreadableDataStartsEmptyInsteadOfCrashing() {
        val s = store(MemPrefs(mapOf("accounts_v1" to "{not json")))
        assertTrue(s.all(hub).isEmpty())
        assertNull(s.current(hub))
        s.upsert(account("u1"), makeCurrent = true)
        assertEquals(1, s.all(hub).size)
    }
}
