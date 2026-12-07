package com.fastcompute.app

import com.fastcompute.app.auth.GoogleAuthRequest
import com.fastcompute.app.auth.GoogleClient
import com.fastcompute.app.auth.Jwt
import com.fastcompute.app.auth.LoopbackServer
import com.fastcompute.app.auth.Pkce
import com.fastcompute.app.auth.SignInCancelledException
import com.fastcompute.app.auth.SignInException
import com.fastcompute.app.auth.SignInPage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.Socket
import java.net.URI
import java.net.URLDecoder
import java.util.Base64

class GoogleSignInTest {
    private val client = GoogleClient("test-client.apps.googleusercontent.com", "test-secret")

    @Test
    fun pkceChallengeMatchesRfc7636Example() {
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", Pkce.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))
    }

    @Test
    fun googleGetsTheSha256HexOfTheRawNonce() {
        val request = GoogleAuthRequest(verifier = "v".repeat(64), state = "state-1", rawNonce = "abc")
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", request.hashedNonce)
    }

    @Test
    fun authUrlUsesTheLoopbackRedirectAndTheDesktopFlow() {
        val request = GoogleAuthRequest()
        val url = URI(request.authUrl(client, "http://127.0.0.1:43210"))
        assertEquals("https", url.scheme)
        assertEquals("accounts.google.com", url.host)
        assertEquals("/o/oauth2/v2/auth", url.path)
        val q = url.rawQuery.split('&').associate { p ->
            URLDecoder.decode(p.substringBefore('='), "UTF-8") to URLDecoder.decode(p.substringAfter('='), "UTF-8")
        }
        assertEquals(client.clientId, q["client_id"])
        assertEquals("http://127.0.0.1:43210", q["redirect_uri"])
        assertEquals("code", q["response_type"])
        assertEquals("openid email profile", q["scope"])
        assertEquals("S256", q["code_challenge_method"])
        assertEquals(Pkce.challenge(request.verifier), q["code_challenge"])
        assertEquals(request.state, q["state"])
        assertEquals(request.hashedNonce, q["nonce"])
        assertEquals("select_account", q["prompt"])
        assertTrue(request.verifier.length in 43..128)
    }

    @Test
    fun jwtClaimsReadAnUnpaddedPayload() {
        val payload = Base64.getUrlEncoder().withoutPadding().encodeToString("{\"nonce\":\"n1\",\"sub\":\"x\"}".toByteArray())
        assertEquals("n1", Jwt.claims("h.$payload.s").getString("nonce"))
    }

    private fun send(port: Int, path: String): String =
        Socket("127.0.0.1", port).use { s ->
            s.getOutputStream().write("GET $path HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n".toByteArray())
            s.getInputStream().readBytes().toString(Charsets.UTF_8)
        }

    @Test
    fun loopbackHoldsTheBrowserUntilSignInIsDoneThenGreets() = runBlocking {
        LoopbackServer("good-state").use { server ->
            assertTrue(server.redirectUri.startsWith("http://127.0.0.1:"))
            val callback = async(Dispatchers.IO) { server.awaitCallback() }
            val notFound = send(server.port, "/favicon.ico")
            assertTrue(notFound.startsWith("HTTP/1.1 404"))
            val page = async(Dispatchers.IO) { send(server.port, "/?state=good-state&code=4%2Fabc&scope=openid") }
            val cb = callback.await()
            assertEquals("4/abc", cb.code)
            assertTrue(server.answered)
            // The browser is still waiting for its page.
            delay(200)
            assertFalse(page.isCompleted)
            cb.finish(SignInPage.render(SignInPage.Kind.OK, "Ishaan"))
            val html = page.await()
            assertTrue(html.startsWith("HTTP/1.1 200"))
            assertTrue(html.contains("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'"))
            assertTrue(html.contains("You're signed in!"))
            assertTrue(html.contains("Welcome, Ishaan."))
            assertTrue(html.contains("fastcompute://signed-in"))
            cb.close() // already answered: nothing more is sent
        }
    }

    @Test
    fun aSignInThatFailsAfterTheCodeShowsTheErrorPage() = runBlocking {
        LoopbackServer("good-state").use { server ->
            val callback = async(Dispatchers.IO) { server.awaitCallback() }
            val page = async(Dispatchers.IO) { send(server.port, "/?state=good-state&code=abc") }
            callback.await().close()
            val html = page.await()
            assertTrue(html.contains("Something went wrong"))
            assertTrue(html.contains("card bad"))
            assertFalse(html.contains("Welcome,"))
        }
    }

    @Test
    fun loopbackRejectsAWrongState() = runBlocking {
        LoopbackServer("good-state").use { server ->
            val result = async(Dispatchers.IO) { runCatching { server.awaitCallback() } }
            val page = send(server.port, "/?state=evil&code=abc")
            assertTrue(page.contains("Something went wrong"))
            val error = result.await().exceptionOrNull()
            assertTrue(error is SignInException && error.detail == "state_mismatch")
            assertEquals("Sign-in did not work. Please try again.", error!!.message)
        }
    }

    @Test
    fun loopbackTreatsAccessDeniedAsCancel() = runBlocking {
        LoopbackServer("good-state").use { server ->
            val result = async(Dispatchers.IO) { runCatching { server.awaitCallback() } }
            val page = send(server.port, "/?state=good-state&error=access_denied")
            assertTrue(page.contains("Sign-in was cancelled"))
            assertTrue(page.contains("fastcompute://open"))
            assertTrue(result.await().exceptionOrNull() is SignInCancelledException)
        }
    }

    @Test
    fun loopbackTimesOut() = runBlocking {
        LoopbackServer("good-state", timeoutMs = 300).use { server ->
            try {
                server.awaitCallback()
                fail("expected a timeout")
            } catch (e: SignInException) {
                assertTrue(e.message!!.contains("too long"))
            }
        }
    }

    @Test
    fun closingTheHelperCancelsTheWait() = runBlocking {
        val server = LoopbackServer("good-state")
        val result = async(Dispatchers.IO) { runCatching { server.awaitCallback() } }
        delay(300)
        server.close()
        assertTrue(result.await().exceptionOrNull() is SignInCancelledException)
    }

    @Test
    fun signedInPageMatchesTheSharedDesign() {
        val ok = SignInPage.render(SignInPage.Kind.OK, "Ishaan")
        assertTrue(ok.startsWith("<!doctype html>"))
        assertTrue(ok.contains("""<main class="card ok">"""))
        assertTrue(ok.contains("""<path class="mark" d="M30 52 L44 66 L71 37"/>"""))
        assertTrue(ok.contains("<h1>You're signed in!</h1><p class=\"hello\">Welcome, Ishaan.</p><p>Go back to FastCompute.</p>"))
        assertTrue(ok.contains("""<a class="btn" href="fastcompute://signed-in">Open FastCompute</a>"""))
        assertTrue(ok.contains("Private by design: other people only see an alias like Host #A7F3."))
        assertFalse(SignInPage.render(SignInPage.Kind.OK).contains("hello\">"))

        val cancelled = SignInPage.render(SignInPage.Kind.CANCELLED, "Ishaan")
        assertTrue(cancelled.contains("""<main class="card bad">"""))
        assertTrue(cancelled.contains("""d="M34 34 L66 66 M66 34 L34 66""""))
        assertTrue(cancelled.contains("<h1>Sign-in was cancelled</h1><p>You can go back to FastCompute and try again.</p>"))
        assertTrue(cancelled.contains("""href="fastcompute://open""""))
        assertFalse(cancelled.contains("Welcome"))

        val error = SignInPage.render(SignInPage.Kind.ERROR)
        assertTrue(error.contains("""<main class="card bad">"""))
        assertTrue(error.contains("<h1>Something went wrong</h1><p>Please go back to FastCompute and try again.</p>"))
        assertTrue(error.contains("""href="fastcompute://open""""))

        for (page in listOf(ok, cancelled, error)) {
            // No scripts, no outside files, no emojis (plain ASCII only).
            assertFalse(page.contains("<script", ignoreCase = true))
            assertFalse(page.contains("src=", ignoreCase = true))
            assertFalse(page.contains("<link", ignoreCase = true))
            assertFalse(page.contains("url(", ignoreCase = true))
            assertTrue(page.all { it.code in 9..126 })
        }
    }

    @Test
    fun namesAreEscapedOnTheSignedInPage() {
        assertEquals("&lt;b&gt;&amp;&quot;x&quot; &#39;y&#39;", SignInPage.escape("<b>&\"x\" 'y'"))
        val page = SignInPage.render(SignInPage.Kind.OK, "<script>alert(1)</script>")
        assertTrue(page.contains("Welcome, &lt;script&gt;alert(1)&lt;/script&gt;."))
        assertFalse(page.contains("<script"))
        assertEquals("Ishaan", SignInPage.firstName("Ishaan", "Ishaan Smith"))
        assertEquals("Ishaan", SignInPage.firstName(null, "  Ishaan   Smith "))
        assertEquals("Ishaan", SignInPage.firstName(" ", "Ishaan"))
        assertNull(SignInPage.firstName(null, "   "))
        assertNull(SignInPage.firstName(null, null))
        assertEquals(40, SignInPage.firstName("x".repeat(100), null)!!.length)
    }
}
