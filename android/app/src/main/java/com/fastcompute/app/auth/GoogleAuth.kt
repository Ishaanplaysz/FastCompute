package com.fastcompute.app.auth

import com.fastcompute.app.BuildConfig
import com.fastcompute.app.data.Http
import com.fastcompute.app.data.Json
import com.fastcompute.app.data.str
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/** [detail] is a short technical reason for logs (never shown to the user). */
open class SignInException(message: String, val detail: String? = null) : Exception(message)

class SignInCancelledException : SignInException("Sign-in was cancelled.")

object Pkce {
    private val random = SecureRandom()

    fun b64url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    fun randomToken(bytes: Int): String = b64url(ByteArray(bytes).also { random.nextBytes(it) })

    fun sha256(text: String): ByteArray = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))

    fun hex(bytes: ByteArray): String {
        val out = CharArray(bytes.size * 2)
        bytes.forEachIndexed { i, b ->
            val v = b.toInt() and 0xff
            out[i * 2] = HEX[v ushr 4]
            out[i * 2 + 1] = HEX[v and 0x0f]
        }
        return String(out)
    }

    private val HEX = "0123456789abcdef".toCharArray()

    /** RFC 7636 S256: BASE64URL(SHA256(verifier)). */
    fun challenge(verifier: String): String = b64url(sha256(verifier))
}

/** The desktop app's Google OAuth client ("Desktop app" type), injected at build time. */
class GoogleClient(val clientId: String, val clientSecret: String) {
    val isConfigured: Boolean get() = clientId.isNotBlank() && clientSecret.isNotBlank()

    companion object {
        const val AUTH_URI = "https://accounts.google.com/o/oauth2/v2/auth"
        const val TOKEN_URI = "https://oauth2.googleapis.com/token"

        fun fromBuildConfig() = GoogleClient(BuildConfig.GOOGLE_CLIENT_ID, BuildConfig.GOOGLE_CLIENT_SECRET)
    }
}

/**
 * One Google sign-in attempt, the same flow as the desktop app (engine/google-auth.js): PKCE S256,
 * a random state, and a nonce (Google receives the SHA-256 hex of the raw nonce, Supabase the raw nonce).
 */
class GoogleAuthRequest(
    val verifier: String = Pkce.randomToken(48),
    val state: String = Pkce.randomToken(24),
    val rawNonce: String = Pkce.randomToken(24),
) {
    val hashedNonce: String = Pkce.hex(Pkce.sha256(rawNonce))

    fun authUrl(client: GoogleClient, redirectUri: String): String {
        val params = linkedMapOf(
            "client_id" to client.clientId,
            "redirect_uri" to redirectUri,
            "response_type" to "code",
            "scope" to "openid email profile",
            "code_challenge" to Pkce.challenge(verifier),
            "code_challenge_method" to "S256",
            "state" to state,
            "nonce" to hashedNonce,
            "prompt" to "select_account",
        )
        return GoogleClient.AUTH_URI + "?" + form(params)
    }

    /** Swaps the code from the redirect for Google's ID token and checks its nonce. Blocking (use Dispatchers.IO). */
    fun exchangeCode(client: GoogleClient, code: String, redirectUri: String): String {
        val body = form(
            linkedMapOf(
                "code" to code,
                "client_id" to client.clientId,
                "client_secret" to client.clientSecret,
                "redirect_uri" to redirectUri,
                "grant_type" to "authorization_code",
                "code_verifier" to verifier,
            ),
        )
        val res = try {
            Http.post(GoogleClient.TOKEN_URI, body, "application/x-www-form-urlencoded")
        } catch (e: IOException) {
            throw SignInException("Can't reach Google. Check your internet connection.")
        }
        val json = try {
            Json.parse(res.body) as? JSONObject
        } catch (e: Exception) {
            null
        } ?: JSONObject()
        val idToken = json.str("id_token")
        if (res.status !in 200..299 || idToken == null) {
            // e.g. invalid_grant: Google's own words are not helpful to a child, so keep it simple.
            throw SignInException("Google did not finish the sign-in. Please try again.", json.str("error"))
        }
        if (Jwt.claims(idToken).str("nonce") != hashedNonce) throw SignInException("Sign-in failed. Please try again.", "nonce_mismatch")
        return idToken
    }

    companion object {
        fun form(params: Map<String, String>): String =
            params.entries.joinToString("&") { (k, v) -> URLEncoder.encode(k, "UTF-8") + "=" + URLEncoder.encode(v, "UTF-8") }
    }
}

object Jwt {
    /** The (unverified) claims of a JWT. Only used to compare the nonce we created ourselves. */
    fun claims(jwt: String): JSONObject {
        val parts = jwt.split('.')
        if (parts.size != 3) return JSONObject()
        return try {
            JSONObject(String(Base64.getUrlDecoder().decode(parts[1]), Charsets.UTF_8))
        } catch (e: Exception) {
            JSONObject()
        }
    }
}
