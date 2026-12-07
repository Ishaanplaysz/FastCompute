package com.fastcompute.app.auth

import android.util.Log
import com.fastcompute.app.BuildConfig
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URLDecoder

/**
 * A one-time web address on the phone itself (http://127.0.0.1:PORT) where Google sends the browser back
 * after sign-in, like the desktop app's loopback flow. Only listens on 127.0.0.1.
 *
 * When Google sends a code, the browser's request is kept open: the app first finishes signing in, then
 * answers with the real result ("You're signed in! Welcome, Ishaan.") through [Callback.finish].
 */
class LoopbackServer(
    private val expectedState: String,
    private val timeoutMs: Long = 5 * 60_000L,
) : Closeable {
    private val socket = ServerSocket().apply {
        reuseAddress = true
        bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 8)
        soTimeout = 250
    }

    val port: Int = socket.localPort
    val redirectUri: String = "http://127.0.0.1:$port"

    /** True once the browser came back with an answer (code, error or a wrong state). */
    @Volatile
    var answered: Boolean = false
        private set

    /** Google's answer with a code. The browser waits until [finish] is called (close() sends the error page). */
    class Callback internal constructor(val code: String, private val client: Socket) : Closeable {
        private var done = false

        @Synchronized
        fun finish(html: String) {
            if (done) return
            done = true
            try {
                respond(client, 200, HTML, html)
            } finally {
                try {
                    client.close()
                } catch (_: Exception) {
                }
            }
        }

        override fun close() = finish(SignInPage.render(SignInPage.Kind.ERROR))
    }

    /** Waits for Google's redirect. Throws (after showing the right page) when sign-in was cancelled or failed. */
    suspend fun awaitCallback(): Callback = withContext(Dispatchers.IO) { acceptLoop(this) }

    private fun acceptLoop(scope: CoroutineScope): Callback {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            scope.ensureActive()
            if (System.currentTimeMillis() > deadline) throw SignInException("Sign-in took too long. Please try again.")
            val client = try {
                socket.accept()
            } catch (e: SocketTimeoutException) {
                continue
            } catch (e: SocketException) {
                if (socket.isClosed) throw SignInCancelledException()
                throw e
            }
            var keepOpen = false
            try {
                val callback = handle(client)
                if (callback != null) {
                    keepOpen = true
                    return callback
                }
            } finally {
                if (!keepOpen) {
                    try {
                        client.close()
                    } catch (_: Exception) {
                    }
                }
            }
        }
    }

    /** Returns the callback, null to keep waiting, or throws when the sign-in failed. */
    private fun handle(client: Socket): Callback? {
        client.soTimeout = 3_000
        val head = try {
            readHead(client.getInputStream())
        } catch (e: Exception) {
            null
        } ?: return null
        val requestLine = head.substringBefore("\r\n").substringBefore("\n")
        val parts = requestLine.split(' ')
        if (parts.size < 2) {
            respond(client, 400, "text/plain; charset=utf-8", "Bad request")
            return null
        }
        val target = parts[1]
        val params = parseQuery(target.substringAfter('?', ""))
        if (parts[0] != "GET" || target.substringBefore('?') != "/" || (!params.containsKey("code") && !params.containsKey("error"))) {
            respond(client, 404, "text/plain; charset=utf-8", "Not found")
            return null
        }
        answered = true
        if (params["state"] != expectedState) {
            respond(client, 200, HTML, SignInPage.render(SignInPage.Kind.ERROR))
            throw SignInException("Sign-in did not work. Please try again.", "state_mismatch")
        }
        val error = params["error"]
        if (error != null) {
            val cancelled = error == "access_denied"
            respond(client, 200, HTML, SignInPage.render(if (cancelled) SignInPage.Kind.CANCELLED else SignInPage.Kind.ERROR))
            throw if (cancelled) SignInCancelledException() else SignInException("Google did not finish the sign-in. Please try again.")
        }
        val code = params["code"]
        if (code.isNullOrBlank()) {
            respond(client, 200, HTML, SignInPage.render(SignInPage.Kind.ERROR))
            throw SignInException("Google did not finish the sign-in. Please try again.")
        }
        return Callback(code, client)
    }

    override fun close() {
        try {
            socket.close()
        } catch (_: Exception) {
        }
    }

    /**
     * Help > "Check my connection": a request from this phone to the helper gets an answer (blocking, about a second).
     * Only for a helper that is not waiting for a real sign-in.
     */
    internal fun probe(): Boolean {
        val ok = java.util.concurrent.atomic.AtomicBoolean(false)
        val knock = Thread {
            ok.set(
                try {
                    com.fastcompute.app.data.ConnectionCheck.knock(port)
                } catch (e: Exception) {
                    false
                },
            )
        }
        knock.start()
        val deadline = System.currentTimeMillis() + 5_000
        while (knock.isAlive && System.currentTimeMillis() < deadline) {
            val client = try {
                socket.accept()
            } catch (e: SocketTimeoutException) {
                continue
            }
            try {
                handle(client) // "/connection-check" is not a sign-in answer: a 404 page
            } catch (_: Exception) {
            } finally {
                try {
                    client.close()
                } catch (_: Exception) {
                }
            }
        }
        knock.join(1_000)
        return ok.get()
    }

    companion object {
        private const val HTML = "text/html; charset=utf-8"
        private const val MAX_HEAD = 16 * 1024

        internal fun readHead(input: InputStream): String? {
            val out = ByteArrayOutputStream()
            var last4 = 0
            while (out.size() < MAX_HEAD) {
                val b = input.read()
                if (b < 0) break
                out.write(b)
                last4 = (last4 shl 8) or b
                if (last4 == 0x0D0A0D0A) break
            }
            if (out.size() == 0) return null
            return String(out.toByteArray(), Charsets.ISO_8859_1)
        }

        internal fun parseQuery(query: String): Map<String, String> {
            val out = LinkedHashMap<String, String>()
            if (query.isEmpty()) return out
            for (pair in query.split('&')) {
                if (pair.isEmpty()) continue
                val key = URLDecoder.decode(pair.substringBefore('='), "UTF-8")
                val value = URLDecoder.decode(pair.substringAfter('=', ""), "UTF-8")
                if (!out.containsKey(key)) out[key] = value
            }
            return out
        }

        private fun respond(client: Socket, status: Int, type: String, body: String) {
            if (BuildConfig.DEBUG && type == HTML) {
                // For automated tests (the browser does not share page text): which page was sent. No secrets.
                Regex("<h1>(.*?)</h1>").find(body)?.let { Log.d("FastCompute", "Sign-in page sent: ${it.groupValues[1]}") }
            }
            val reason = when (status) {
                200 -> "OK"
                400 -> "Bad Request"
                else -> "Not Found"
            }
            val bytes = body.toByteArray(Charsets.UTF_8)
            val head = "HTTP/1.1 $status $reason\r\n" +
                "Content-Type: $type\r\n" +
                "Content-Length: ${bytes.size}\r\n" +
                "Cache-Control: no-store\r\n" +
                "Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\n" +
                "Referrer-Policy: no-referrer\r\n" +
                "X-Content-Type-Options: nosniff\r\n" +
                "Connection: close\r\n\r\n"
            try {
                val out = client.getOutputStream()
                out.write(head.toByteArray(Charsets.ISO_8859_1))
                out.write(bytes)
                out.flush()
            } catch (_: Exception) {
            }
        }
    }
}
