package com.fastcompute.app

import com.fastcompute.app.data.Account
import com.fastcompute.app.data.AccountStore
import com.fastcompute.app.data.AdState
import com.fastcompute.app.data.BlockedException
import com.fastcompute.app.data.ConnectionCheck
import com.fastcompute.app.data.HubClient
import com.fastcompute.app.data.HubConfig
import com.fastcompute.app.data.HubException
import com.fastcompute.app.data.HubNeedsUpdateException
import com.fastcompute.app.data.HubOfflineException
import com.fastcompute.app.data.HubStatus
import com.fastcompute.app.data.OutOfSupportException
import com.fastcompute.app.data.TooOldToRentShareException
import com.fastcompute.app.ui.AppViewModel
import kotlinx.coroutines.runBlocking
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
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/** A hub that answers each function with a set status and body, and keeps every request it got. */
internal class ScriptedHub : Closeable {
    class Req(val path: String, val headers: Map<String, String>, val body: String)

    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val url = "http://127.0.0.1:${server.localPort}"
    val requests = CopyOnWriteArrayList<Req>()
    val answers = ConcurrentHashMap<String, Pair<Int, String>>()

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

    private fun serve(s: Socket) = s.use {
        val input = BufferedInputStream(s.getInputStream())
        val head = ByteArrayOutputStream()
        var last4 = 0
        while (true) {
            val b = input.read()
            if (b < 0) break
            head.write(b)
            last4 = (last4 shl 8) or b
            if (last4 == 0x0D0A0D0A) break
        }
        val lines = String(head.toByteArray(), Charsets.ISO_8859_1).split("\r\n")
        val path = lines[0].split(" ")[1].substringBefore('?')
        val headers = lines.drop(1).filter { ':' in it }.associate { it.substringBefore(':').trim().lowercase() to it.substringAfter(':').trim() }
        val body = ByteArray(headers["content-length"]?.toInt() ?: 0)
        var read = 0
        while (read < body.size) {
            val n = input.read(body, read, body.size - read)
            if (n < 0) break
            read += n
        }
        requests.add(Req(path, headers, String(body, Charsets.UTF_8)))
        val (status, text) = answers[path] ?: (404 to """{"code":"PGRST202","message":"Could not find the function"}""")
        val bytes = text.toByteArray(Charsets.UTF_8)
        s.getOutputStream().apply {
            write("HTTP/1.1 $status X\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
            write(bytes)
            flush()
        }
    }

    override fun close() = server.close()
}

/** What the app learns from every hub answer: its version headers, the status light, "out of support" and bans. */
class HubSignalsTest {
    private val hub = ScriptedHub()
    private val store = AccountStore(MemPrefs())
    private val client = HubClient({ HubConfig(hub.url, "test-key", true) }, store)
    private val statuses = CopyOnWriteArrayList<HubStatus>()
    private val outOfSupport = CopyOnWriteArrayList<OutOfSupportException>()
    private val tooOld = CopyOnWriteArrayList<TooOldToRentShareException>()
    private val blocked = CopyOnWriteArrayList<BlockedException>()
    private val alice = store.upsert(Account(hub.url, "alice", "acc-alice", "ref-alice", System.currentTimeMillis() + 3_600_000, name = "Alice"), makeCurrent = true)

    init {
        client.onStatus = { statuses.add(it) }
        client.onOutOfSupport = { outOfSupport.add(it) }
        client.onTooOldToRentShare = { tooOld.add(it) }
        client.onBlocked = { blocked.add(it) }
    }

    @After
    fun tearDown() = hub.close()

    private suspend fun failure(function: String): Exception = try {
        client.rpc(function)
        fail("expected the hub to refuse $function")
        throw IllegalStateException()
    } catch (e: HubException) {
        e
    }

    @Test
    fun everyHubCallSaysWhichAppItIs() = runBlocking {
        hub.answers["/rest/v1/rpc/account_overview"] = 200 to """{"profile":{"id":"alice"}}"""
        hub.answers["/rest/v1/rpc/hub_info"] = 200 to """{"hub":9,"latest":"0.0.1.4","min":"0.0.1.3","download":"https://example.com","support":"help@example.com"}"""
        client.rpc("account_overview")
        val info = client.hubInfo()
        assertEquals("0.0.1.3", info.min)
        val (signedIn, signedOut) = hub.requests.toList()
        for (r in listOf(signedIn, signedOut)) {
            assertEquals(BuildConfig.HUB_VERSION, r.headers["x-fastcompute-version"])
            assertEquals("phone", r.headers["x-fastcompute-platform"])
            assertEquals("test-key", r.headers["apikey"])
        }
        assertEquals("Bearer acc-alice", signedIn.headers["authorization"])
        // hub_info works signed out: no token is sent with it.
        assertEquals("/rest/v1/rpc/hub_info", signedOut.path)
        assertNull(signedOut.headers["authorization"])
        assertEquals("{}", signedOut.body)
    }

    @Test
    fun connectionCheckUsesCompatibilityForBothMinimumsAndDoesNotAdvertiseAPcPatch() {
        val parts = BuildConfig.HUB_VERSION.split('.')
        val next = (parts.dropLast(1) + (parts.last().toInt() + 1).toString()).joinToString(".")
        fun checkHub(min: String, active: String): ConnectionCheck.Step {
            hub.answers["/rest/v1/rpc/hub_info"] = 200 to """{"hub":15,"latest":"$next","min":"$min","active_min":"$active"}"""
            return ConnectionCheck.hub(hub.url, "test-key")
        }
        val normal = checkHub(BuildConfig.HUB_VERSION, BuildConfig.HUB_VERSION)
        val request = hub.requests.single()
        assertEquals(BuildConfig.HUB_VERSION, request.headers["x-fastcompute-version"])
        assertEquals("phone", request.headers["x-fastcompute-platform"])
        assertTrue(normal.ok)
        assertFalse(normal.detail.contains(next))
        assertFalse(normal.detail.contains("view only"))
        val viewOnly = checkHub(BuildConfig.HUB_VERSION, next)
        assertTrue(viewOnly.ok)
        assertTrue(viewOnly.detail.contains("view only"))
        assertFalse(viewOnly.detail.contains(next))
        val unsupported = checkHub(next, next)
        assertFalse(unsupported.ok)
        assertTrue(unsupported.detail.contains("Android V${BuildConfig.VERSION_NAME}"))
        assertFalse(unsupported.detail.contains(next))
    }

    @Test
    fun theStatusLightFollowsTheHubsAnswers() = runBlocking {
        hub.answers["/rest/v1/rpc/account_overview"] = 200 to """{}"""
        client.rpc("account_overview")
        assertEquals(listOf(HubStatus.Working), statuses.toList())
        // The hub answered "no": it is still working.
        hub.answers["/rest/v1/rpc/create_rental"] = 400 to """{"code":"P0001","message":"not enough credits"}"""
        assertFalse(failure("create_rental") is HubNeedsUpdateException)
        assertEquals(HubStatus.Working, statuses.last())
        // "Could not find the function": the hub is being updated.
        assertTrue(failure("ad_status") is HubNeedsUpdateException)
        assertEquals(HubStatus.Updating, statuses.last())
        // A busy hub changes nothing (it says so in its own message instead).
        val count = statuses.size
        hub.answers["/rest/v1/rpc/list_offers"] = 503 to """{"message":"upstream connect error"}"""
        assertTrue(failure("list_offers").message!!.contains("busy"))
        assertEquals(count, statuses.size)
        // Not reachable at all: offline.
        hub.close()
        assertTrue(failure("account_overview") is HubOfflineException)
        assertEquals(HubStatus.Offline, statuses.last())
    }

    @Test
    fun outOfSupportKeepsTheHubsWordsForDiagnosticsOnly() = runBlocking {
        val words = "This version of FastCompute (V0.0.1.2) is out of support. Please update to the newest version (V0.0.1.4) to keep using FastCompute."
        hub.answers["/rest/v1/rpc/account_overview"] = 403 to JSONObject().put("code", "42501").put("message", words).put("hint", "out_of_support").toString()
        val e = failure("account_overview")
        assertTrue(e is OutOfSupportException)
        assertEquals(words, (e as OutOfSupportException).detail)
        assertEquals(OutOfSupportException.phoneMessage, e.message)
        assertEquals(listOf(e), outOfSupport.toList())
        assertTrue(blocked.isEmpty())
    }

    @Test
    fun tooOldToRentShareIsToldButTheRestKeepsWorking() = runBlocking {
        val words = "This version of FastCompute (V0.0.2.0) can't rent or share any more. Please update to V0.0.2.1 to rent and share again."
        val adWords = "This version of FastCompute (V0.0.2.0) can't rent, share or earn credits from ads any more. Please update to V0.0.2.1 to use them again."
        // The real hub (PostgREST) passes the hint on; a hub that drops hints still says the words.
        hub.answers["/rest/v1/rpc/answer_rental_request"] = 403 to
            JSONObject().put("code", "42501").put("message", words).put("hint", "too_old_to_rent_share").toString()
        hub.answers["/rest/v1/rpc/create_rental"] = 400 to JSONObject().put("code", "P0001").put("message", words).put("hint", JSONObject.NULL).toString()
        hub.answers["/rest/v1/rpc/claim_ad_reward"] = 400 to
            JSONObject().put("code", "P0001").put("message", adWords).put("hint", "too_old_to_rent_share").toString()
        hub.answers["/rest/v1/rpc/ad_keep_going"] = 400 to JSONObject().put("code", "P0001").put("message", adWords).toString()
        val said = mapOf("answer_rental_request" to words, "create_rental" to words, "claim_ad_reward" to adWords, "ad_keep_going" to adWords)
        for ((fn, text) in said) {
            val e = failure(fn)
            assertTrue("$fn: ${e.javaClass.simpleName}", e is TooOldToRentShareException)
            assertEquals(text, e.message)
        }
        assertEquals(said.values.toList(), tooOld.map { it.message })
        assertEquals(HubStatus.Working, statuses.last())
        // Not out of support, not a ban, not a sign-out: the account stays and the other calls still work.
        assertTrue(outOfSupport.isEmpty())
        assertTrue(blocked.isEmpty())
        assertEquals(alice.key, store.current(hub.url)?.key)
        hub.answers["/rest/v1/rpc/account_overview"] = 200 to """{"profile":{"id":"alice"}}"""
        assertTrue(client.rpc("account_overview") is JSONObject)
    }

    @Test
    fun bansCarryTheHubsWordsAndWhoTheyAreFor() = runBlocking {
        val account = "This Google account is banned from FastCompute for running an ad farm. If you think this is a mistake, write to Support.FastCompute@gmail.com."
        hub.answers["/rest/v1/rpc/ensure_profile"] = 403 to JSONObject().put("code", "42501").put("message", account).toString()
        val a = failure("ensure_profile") as BlockedException
        assertFalse(a.connection)
        assertEquals(account, a.message)
        assertEquals(alice.key, a.accountKey)
        val connection = "FastCompute is blocked on this internet connection until 6 Mar 2027 because of repeated abuse."
        hub.answers["/rest/v1/rpc/claim_ad_reward"] = 403 to JSONObject().put("code", "42501").put("message", connection).toString()
        val c = failure("claim_ad_reward") as BlockedException
        assertTrue(c.connection)
        assertEquals(listOf(false, true), blocked.map { it.connection })
        // A ban is not a sign-out: the account stays on the phone.
        assertEquals(alice.key, store.current(hub.url)?.key)
    }

    @Test
    fun deletingMyAccountForgetsItOnlyAfterTheHubsOk() = runBlocking {
        val bob = store.upsert(Account(hub.url, "bob", "acc-bob", "ref-bob", System.currentTimeMillis() + 3_600_000, name = "Bob"), makeCurrent = false)
        suspend fun refused(): HubException = try {
            client.deleteMyAccount(alice)
            fail("expected the hub to refuse")
            throw IllegalStateException()
        } catch (e: HubException) {
            e
        }
        // A hub without the function, the hub's own "no" and an answer without its OK change nothing on the phone.
        val tooOldHub = refused()
        assertTrue(tooOldHub is HubNeedsUpdateException)
        assertEquals("This needs an online update first, so nothing was deleted.", AppViewModel.deleteAccountError(tooOldHub))
        val words = "A banned account can't be deleted in the app: please write to Support.FastCompute@gmail.com."
        hub.answers["/rest/v1/rpc/delete_my_account"] = 400 to JSONObject().put("code", "P0001").put("message", words).toString()
        assertEquals(words, AppViewModel.deleteAccountError(refused()))
        hub.answers["/rest/v1/rpc/delete_my_account"] = 200 to """{"ok":false}"""
        refused()
        assertEquals(setOf(alice.key, bob.key), client.accounts().map { it.key }.toSet())
        hub.answers["/rest/v1/rpc/delete_my_account"] = 200 to """{"ok":true}"""
        client.deleteMyAccount(alice)
        val sent = hub.requests.last()
        assertEquals("Bearer acc-alice", sent.headers["authorization"])
        assertEquals("{}", sent.body)
        assertEquals(listOf(bob.key), client.accounts().map { it.key })
    }

    @Test
    fun aV9AdAnswerComesThroughTheHubIntact() = runBlocking {
        hub.answers["/rest/v1/rpc/ad_status"] = 200 to """{"status":"limit_reached","ok":false,"reward_micro":0,"credits_micro":250000000,
            "next_ad_at":"2026-12-07T12:00:00+00:00","retry_after_seconds":9000,"ban_expires_at":null,
            "notice":"You watched 35 ads in 3 hours. That is the most for now. You can watch more when the timer ends.",
            "ads_in_window":35,"window_limit":35,"window_hours":3,"cooldown_seconds":300,"strikes":0,"ssv":false}"""
        val s = AdState.parse(client.rpc("ad_status") as JSONObject)!!
        assertEquals(AdState.LIMIT, s.status)
        assertTrue(s.waits)
        assertEquals(9000L, s.retryAfterSeconds)
        assertTrue(s.notice!!.startsWith("You watched 35 ads"))
        assertEquals(false, s.ssv)
    }
}
