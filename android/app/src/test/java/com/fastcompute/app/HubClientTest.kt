package com.fastcompute.app

import com.fastcompute.app.data.Account
import com.fastcompute.app.data.AccountStore
import com.fastcompute.app.data.HubClient
import com.fastcompute.app.data.HubConfig
import com.fastcompute.app.data.HubException
import com.fastcompute.app.data.HubNeedsUpdateException
import com.fastcompute.app.data.HubOfflineException
import com.fastcompute.app.data.SignedOutException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** A tiny stand-in for Supabase: rotating refresh tokens (each works once), one RPC, and logout. */
private class FakeHub : Closeable {
    class Req(val path: String, val query: String, val headers: Map<String, String>, val body: String)

    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val url = "http://127.0.0.1:${server.localPort}"
    val requests = CopyOnWriteArrayList<Req>()
    val refreshes = ConcurrentHashMap<String, AtomicInteger>()
    private val refreshTokens = ConcurrentHashMap<String, String>()
    private val accessTokens = ConcurrentHashMap<String, String>()
    @Volatile var beforeRefresh: () -> Unit = {}
    /** HTTP status to answer instead (null = work normally). */
    @Volatile var failRefresh: Int? = null
    @Volatile var failRpc: Int? = null

    init {
        Thread {
            while (!server.isClosed) {
                val s = try {
                    server.accept()
                } catch (e: Exception) {
                    break
                }
                Thread { serve(s) }.apply { isDaemon = true }.start()
            }
        }.apply { isDaemon = true }.start()
    }

    fun issue(user: String, n: Int): Pair<String, String> {
        val access = "acc-$user-$n"
        val refresh = "ref-$user-$n"
        accessTokens[access] = user
        refreshTokens[refresh] = user
        return access to refresh
    }

    fun refreshCount(user: String) = refreshes[user]?.get() ?: 0

    private fun handle(r: Req): Pair<Int, String> = when {
        r.path == "/auth/v1/token" && r.query == "grant_type=refresh_token" -> {
            beforeRefresh()
            val token = JSONObject(r.body).getString("refresh_token")
            val user = if (failRefresh != null) null else refreshTokens.remove(token)
            if (failRefresh != null) {
                failRefresh!! to """{"message":"upstream connect error"}"""
            } else if (user == null) {
                400 to """{"error":"invalid_grant","error_description":"Invalid Refresh Token: Already Used"}"""
            } else {
                Thread.sleep(150) // a slow network makes races likely
                val n = refreshes.getOrPut(user) { AtomicInteger() }.incrementAndGet()
                val (access, refresh) = issue(user, n)
                200 to """{"access_token":"$access","refresh_token":"$refresh","expires_in":3600,"user":{"id":"$user"}}"""
            }
        }
        r.path == "/rest/v1/rpc/whoami" -> {
            val user = accessTokens[r.headers["authorization"].orEmpty().removePrefix("Bearer ")]
            when {
                failRpc != null -> failRpc!! to """{"message":"canceling statement due to statement timeout"}"""
                user == null -> 400 to """{"message":"bad token"}"""
                else -> 200 to """{"user":"$user"}"""
            }
        }
        r.path == "/auth/v1/logout" -> 204 to ""
        else -> 404 to """{"code":"PGRST202","message":"Could not find the function"}"""
    }

    private fun serve(s: Socket) {
        s.use {
            val input = BufferedInputStream(s.getInputStream())
            val lines = readHead(input).split("\r\n")
            val target = lines[0].split(" ")[1]
            val headers = lines.drop(1).filter { ':' in it }.associate { it.substringBefore(':').trim().lowercase() to it.substringAfter(':').trim() }
            val body = ByteArray(headers["content-length"]?.toInt() ?: 0)
            var read = 0
            while (read < body.size) {
                val n = input.read(body, read, body.size - read)
                if (n < 0) break
                read += n
            }
            val req = Req(target.substringBefore('?'), target.substringAfter('?', ""), headers, String(body, Charsets.UTF_8))
            requests.add(req)
            val (status, text) = handle(req)
            val bytes = text.toByteArray(Charsets.UTF_8)
            val head = "HTTP/1.1 $status X\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
            s.getOutputStream().apply {
                write(head.toByteArray(Charsets.ISO_8859_1))
                write(bytes)
                flush()
            }
        }
    }

    private fun readHead(input: InputStream): String {
        val out = ByteArrayOutputStream()
        var last4 = 0
        while (true) {
            val b = input.read()
            if (b < 0) break
            out.write(b)
            last4 = (last4 shl 8) or b
            if (last4 == 0x0D0A0D0A) break
        }
        return String(out.toByteArray(), Charsets.ISO_8859_1)
    }

    override fun close() = server.close()
}

class HubClientTest {
    private val hub = FakeHub()
    private val store = AccountStore(MemPrefs())
    private val client = HubClient({ HubConfig(hub.url, "local-test-hub", true) }, store)

    @After
    fun tearDown() = hub.close()

    /** An account whose access token has expired: the next call must refresh first. */
    private fun expiredAccount(user: String, current: Boolean = true): Account {
        val (access, refresh) = hub.issue(user, 0)
        return store.upsert(Account(hub.url, user, access, refresh, System.currentTimeMillis() - 1_000, name = user), current)
    }

    private fun whoami(result: Any?) = (result as JSONObject).getString("user")

    @Test
    fun manyCallsAtOnceShareOneRefreshAndKeepTheNewestToken() = runBlocking {
        val a = expiredAccount("alice")
        val users = (1..6).map { async(Dispatchers.IO) { whoami(client.rpc("whoami")) } }.awaitAll()
        assertEquals(List(6) { "alice" }, users)
        assertEquals(1, hub.refreshCount("alice"))
        assertEquals("ref-alice-1", store.get(a.key)!!.refreshToken)
        // Later calls use the stored token without refreshing again.
        assertEquals("alice", whoami(client.rpc("whoami")))
        assertEquals(1, hub.refreshCount("alice"))
    }

    @Test
    fun twoAccountsRefreshSeparatelyAndNeverMixTokens() = runBlocking {
        val a = expiredAccount("alice")
        val b = expiredAccount("ben", current = false)
        val calls = (1..4).flatMap { listOf(a, b) }.map { acct -> async(Dispatchers.IO) { acct.userId to whoami(client.rpc("whoami", account = acct)) } }
        for ((asked, answered) in calls.awaitAll()) assertEquals(asked, answered)
        assertEquals(1, hub.refreshCount("alice"))
        assertEquals(1, hub.refreshCount("ben"))
        assertEquals("ref-alice-1", store.get(a.key)!!.refreshToken)
        assertEquals("ref-ben-1", store.get(b.key)!!.refreshToken)
        // Without an account, the current one is used.
        assertEquals("alice", whoami(client.rpc("whoami")))
    }

    @Test
    fun signingOutDuringARefreshUsesTheNewestTokenToSignOutOnlyThisPhone() = runBlocking {
        val a = expiredAccount("alice")
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        hub.beforeRefresh = {
            started.countDown()
            release.await(5, TimeUnit.SECONDS)
        }
        val call = async(Dispatchers.IO) { runCatching { client.rpc("whoami", account = a) } }
        withContext(Dispatchers.IO) { assertTrue(started.await(5, TimeUnit.SECONDS)) }
        val forgotten = async(Dispatchers.IO) { client.forget(a) }
        release.countDown()
        call.await()
        val removed = forgotten.await()!!
        assertEquals("ref-alice-1", removed.refreshToken)
        assertNull(store.get(a.key))
        assertNull(store.current(hub.url))

        client.endSession(removed)
        val logout = hub.requests.single { it.path == "/auth/v1/logout" }
        assertEquals("scope=local", logout.query)
        assertEquals("Bearer acc-alice-1", logout.headers["authorization"])
    }

    @Test
    fun aRefreshThatEndsAfterTheAccountWasRemovedSignsThatSessionOut() = runBlocking {
        val a = expiredAccount("alice")
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        hub.beforeRefresh = {
            started.countDown()
            release.await(5, TimeUnit.SECONDS)
        }
        val call = async(Dispatchers.IO) { runCatching { client.rpc("whoami", account = a) } }
        withContext(Dispatchers.IO) { assertTrue(started.await(5, TimeUnit.SECONDS)) }
        store.remove(a.key)
        release.countDown()
        val error = call.await().exceptionOrNull()
        assertTrue(error is SignedOutException && error.accountKey == a.key)
        assertNull("the account must not come back", store.get(a.key))
        val logout = hub.requests.single { it.path == "/auth/v1/logout" }
        assertEquals("scope=local", logout.query)
        assertEquals("Bearer acc-alice-1", logout.headers["authorization"])
    }

    @Test
    fun aDeadRefreshTokenRemovesOnlyThatAccount() = runBlocking {
        val b = expiredAccount("ben", current = false)
        val a = store.upsert(
            Account(hub.url, "alice", "acc-alice-x", "used-up", System.currentTimeMillis() - 1_000, name = "Alice"),
            makeCurrent = true,
        )
        try {
            client.rpc("whoami")
            fail("expected SignedOutException")
        } catch (e: SignedOutException) {
            assertEquals(a.key, e.accountKey)
            assertEquals("Alice", e.accountName)
        }
        assertNull(store.get(a.key))
        assertEquals("ben", whoami(client.rpc("whoami", account = b)))
    }

    @Test
    fun endSessionRefreshesAnExpiredTokenFirst() = runBlocking {
        val (access, refresh) = hub.issue("carl", 0)
        client.endSession(Account(hub.url, "carl", access, refresh, System.currentTimeMillis() - 1_000))
        val logout = hub.requests.single { it.path == "/auth/v1/logout" }
        assertEquals("scope=local", logout.query)
        assertEquals("Bearer acc-carl-1", logout.headers["authorization"])
    }

    @Test
    fun aBusyHubIsNotASignOut() = runBlocking {
        val a = expiredAccount("alice")
        hub.failRefresh = 503
        try {
            client.rpc("whoami")
            fail("expected a busy hub")
        } catch (e: HubException) {
            assertFalse(e is SignedOutException)
            assertEquals("The FastCompute hub is busy right now. Please try again in a minute.", e.message)
        }
        assertEquals("the account and its refresh token stay", "ref-alice-0", store.get(a.key)!!.refreshToken)
        hub.failRefresh = null
        hub.failRpc = 502
        try {
            client.rpc("whoami")
            fail("expected a busy hub")
        } catch (e: HubException) {
            assertEquals(502, e.status)
            assertTrue(e.message!!.contains("busy"))
        }
        hub.failRpc = null
        assertEquals("alice", whoami(client.rpc("whoami")))
    }

    @Test
    fun hubErrorsAreShownInPlainWords() = runBlocking {
        // A token the hub does not know (but not expired): the hub answers 400 with database words.
        store.upsert(Account(hub.url, "zed", "acc-unknown", "ref-unknown", System.currentTimeMillis() + 3_600_000), makeCurrent = true)
        try {
            client.rpc("whoami")
            fail("expected HubException")
        } catch (e: HubException) {
            assertEquals("The FastCompute hub could not do that right now. Please try again.", e.message)
            assertEquals("bad token", e.detail)
            assertEquals(400, e.status)
        }
    }

    @Test
    fun missingFunctionsAndAnOfflineHubAreToldApart() = runBlocking {
        expiredAccount("alice")
        try {
            client.rpc("account_overview")
            fail("expected HubNeedsUpdateException")
        } catch (e: HubNeedsUpdateException) {
            assertEquals("account_overview", e.function)
        }
        hub.close()
        try {
            client.rpc("whoami")
            fail("expected HubOfflineException")
        } catch (e: HubOfflineException) {
            assertTrue(e.message!!.contains("internet"))
        }
        // Offline is not "signed out": the account stays.
        assertEquals(1, store.all(hub.url).size)
    }
}
