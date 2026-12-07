package com.fastcompute.app

import com.fastcompute.app.auth.LoopbackServer
import com.fastcompute.app.data.ConnectionCheck
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ServerSocket
import java.net.Socket

/** Help > "Check my connection": the sign-in helper check, and the summary people can paste into an email. */
class ConnectionCheckTest {
    @Test
    fun theSignInHelperAnswersItsOwnPhone() {
        LoopbackServer("state-x", timeoutMs = 5_000).use { srv ->
            assertTrue(srv.probe())
            assertFalse("a connection check is not a sign-in answer", srv.answered)
        }
    }

    @Test
    fun aHelperStillWorksForTheRealSignInAfterACheck() = runBlocking {
        LoopbackServer("state-y", timeoutMs = 10_000).use { srv ->
            assertTrue(srv.probe())
            val waiting = async(Dispatchers.IO) { srv.awaitCallback() }
            delay(200)
            Socket("127.0.0.1", srv.port).use { s ->
                s.getOutputStream().write("GET /?state=state-y&code=abc HTTP/1.1\r\nHost: x\r\n\r\n".toByteArray())
                s.getOutputStream().flush()
                val cb = waiting.await()
                assertEquals("abc", cb.code)
                cb.finish("<h1>ok</h1>")
                assertTrue(s.getInputStream().bufferedReader().readLine().startsWith("HTTP/1.1 200"))
            }
        }
    }

    @Test
    fun knockSaysNoWhenNothingAnswers() {
        // A port that accepts but never answers (like a frozen app): the knock gives up instead of hanging.
        ServerSocket(0).use { silent ->
            val started = System.nanoTime()
            assertFalse(runCatching { ConnectionCheck.knock(silent.localPort) }.getOrDefault(false))
            assertTrue((System.nanoTime() - started) / 1_000_000 < 8_000)
        }
    }

    @Test
    fun summaryHasOneLinePerCheck() {
        val text = ConnectionCheck.summary(
            listOf(
                ConnectionCheck.Step("Internet", true, "Working."),
                ConnectionCheck.Step("FastCompute hub", false, "Can't reach the hub."),
            ),
        )
        assertEquals("OK - Internet: Working.\nPROBLEM - FastCompute hub: Can't reach the hub.", text)
    }
}
