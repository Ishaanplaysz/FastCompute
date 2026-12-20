package com.fastcompute.app.data

import com.fastcompute.app.BuildConfig
import com.fastcompute.app.auth.LoopbackServer
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import javax.net.ssl.SSLException

/**
 * Help > "Check my connection": tests each thing FastCompute needs, one by one, and says in simple words which one
 * does not work (people can't always send a screenshot; they can read this out).
 */
object ConnectionCheck {
    data class Step(val name: String, val ok: Boolean, val detail: String)

    private const val INTERNET_URL = "https://connectivitycheck.gstatic.com/generate_204"
    private const val GOOGLE_URL = "https://accounts.google.com/.well-known/openid-configuration"
    private const val GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"

    /** Runs every check (blocking: call it from Dispatchers.IO). [hubUrl]/[apiKey]: the hub this app uses. */
    fun run(hubUrl: String, apiKey: String): List<Step> {
        val steps = ArrayList<Step>()
        steps += internet()
        val host = try {
            URL(hubUrl).host
        } catch (e: Exception) {
            ""
        }
        val dns = hubAddress(host, hubUrl)
        steps += dns
        steps += if (dns.ok) hub(hubUrl, apiKey) else Step(HUB, false, "Skipped: the hub's address was not found.")
        steps += google()
        steps += helper()
        return steps
    }

    /** One line per check, for "Email us" and problem reports. */
    fun summary(steps: List<Step>): String =
        steps.joinToString("\n") { "${if (it.ok) "OK" else "PROBLEM"} - ${it.name}: ${it.detail}" }

    private const val INTERNET = "Internet"
    private const val HUB_ADDRESS = "FastCompute hub address"
    private const val HUB = "FastCompute hub"
    private const val GOOGLE = "Google sign-in"
    private const val HELPER = "Sign-in helper on this phone"

    private fun internet(): Step = try {
        val status = get(INTERNET_URL)
        if (status == 204) Step(INTERNET, true, "Working.")
        else Step(INTERNET, false, "This network wants you to sign in or agree to something first (a Wi-Fi login page?).")
    } catch (e: IOException) {
        Step(INTERNET, false, "This phone is not connected to the internet. Turn on Wi-Fi or mobile data.")
    }

    private fun hubAddress(host: String, hubUrl: String): Step {
        if (host.isEmpty()) return Step(HUB_ADDRESS, false, "The hub address in this app looks wrong ($hubUrl).")
        if (host == "10.0.2.2" || host == "127.0.0.1" || host.matches(Regex("^\\d+\\.\\d+\\.\\d+\\.\\d+$"))) {
            return Step(HUB_ADDRESS, true, "Test hub at $host.")
        }
        return try {
            val found = InetAddress.getAllByName(host)
            if (found.isEmpty()) blockedDns() else Step(HUB_ADDRESS, true, "Found.")
        } catch (e: UnknownHostException) {
            blockedDns()
        } catch (e: SecurityException) {
            Step(HUB_ADDRESS, false, "This phone does not let FastCompute use the internet.")
        }
    }

    private fun blockedDns() = Step(
        HUB_ADDRESS,
        false,
        "Your internet provider can't find the FastCompute hub (it may be blocking it). Try another Wi-Fi, " +
            "or turn on Private DNS: Settings > Network > Private DNS > dns.google",
    )

    internal fun hub(hubUrl: String, apiKey: String): Step = try {
        val res = Http.post(
            "$hubUrl/rest/v1/rpc/hub_info",
            "{}",
            "application/json",
            mapOf("apikey" to apiKey, "x-fastcompute-version" to BuildConfig.HUB_VERSION, "x-fastcompute-platform" to "phone"),
        )
        when {
            res.status in 200..299 -> {
                val info = try {
                    (Json.parse(res.body) as? org.json.JSONObject)?.let { HubInfo.parse(it) }
                } catch (e: Exception) {
                    null
                }
                when {
                    info == null -> Step(HUB, true, "Working.")
                    info.outOfSupport() -> Step(HUB, false, OutOfSupportException.phoneMessage)
                    info.tooOldToRentShare() -> Step(HUB, true, "Working (view only). Update the phone app to rent, share or earn from ads.")
                    else -> Step(HUB, true, "Working (hub ${info.hub}).")
                }
            }
            res.status == 404 -> Step(HUB, false, "The hub is being updated. Please try again in a few minutes.")
            res.status == 429 || res.status >= 500 -> Step(HUB, false, "The hub is busy or down right now (HTTP ${res.status}). Please try again later.")
            res.status == 401 || res.status == 403 -> Step(HUB, false, "The hub did not accept this app (HTTP ${res.status}). Please update FastCompute.")
            else -> Step(HUB, false, "The hub answered with an error (HTTP ${res.status}).")
        }
    } catch (e: SSLException) {
        Step(HUB, false, "The connection to the hub was not safe, so it was stopped. Your network may be blocking or changing it. Try another Wi-Fi or mobile data.")
    } catch (e: SocketTimeoutException) {
        Step(HUB, false, "The hub did not answer in time. Your internet may be slow, or your provider may be blocking it.")
    } catch (e: IOException) {
        Step(HUB, false, "Can't reach the hub. Your internet provider may be blocking it: try another Wi-Fi or mobile data.")
    }

    private fun google(): Step = try {
        val a = get(GOOGLE_URL)
        // The token address answers "method not allowed" to a plain look: that still means it can be reached.
        val b = get(GOOGLE_TOKEN_URL)
        if (a == 200 && b in 200..499) Step(GOOGLE, true, "Working.")
        else Step(GOOGLE, false, "Google's sign-in pages answered with an error (HTTP $a / $b).")
    } catch (e: IOException) {
        Step(GOOGLE, false, "Can't reach Google's sign-in pages. Check your internet.")
    }

    /** The one-time web address on this phone (127.0.0.1) that Google sends the browser back to after sign-in. */
    private fun helper(): Step {
        val server = try {
            LoopbackServer("connection-check", timeoutMs = 5_000)
        } catch (e: Exception) {
            return Step(HELPER, false, "This phone did not let FastCompute open its sign-in helper (${e.javaClass.simpleName}).")
        }
        return server.use { srv ->
            try {
                val answered = srv.probe()
                if (answered) Step(HELPER, true, "Working.")
                else Step(HELPER, false, "The sign-in helper did not answer. Restart the phone and try again.")
            } catch (e: IOException) {
                Step(HELPER, false, "The sign-in helper could not be reached on this phone (${e.javaClass.simpleName}).")
            }
        }
    }

    private fun get(url: String): Int {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 10_000
            conn.readTimeout = 10_000
            conn.instanceFollowRedirects = false
            conn.useCaches = false
            return conn.responseCode
        } finally {
            conn.disconnect()
        }
    }

    /** Connects to a local port and sends one request; true if anything answered (blocking). */
    internal fun knock(port: Int): Boolean {
        Socket().use { s ->
            s.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 3_000)
            s.soTimeout = 3_000
            s.getOutputStream().write("GET /connection-check HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
            s.getOutputStream().flush()
            val first = s.getInputStream().bufferedReader(Charsets.ISO_8859_1).readLine()
            return first?.startsWith("HTTP/1.1 ") == true
        }
    }
}
