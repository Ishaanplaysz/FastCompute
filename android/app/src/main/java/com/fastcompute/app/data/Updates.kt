package com.fastcompute.app.data

import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.PublicKey
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.Base64

/**
 * Updates come from GitHub Releases (Ishaanplaysz/FastCompute). latest.json says what the newest release is, and
 * latest.json.sig is an ECDSA P-256 / SHA-256 signature (DER, base64) over its exact bytes. Nothing in latest.json is
 * trusted before the signature checks out; the APK itself is checked against the signed size and SHA-256.
 */
object Updates {
    const val REPO = "Ishaanplaysz/FastCompute"
    const val LATEST_JSON = "https://github.com/$REPO/releases/latest/download/latest.json"
    const val LATEST_SIG = "$LATEST_JSON.sig"
    const val RELEASES_PAGE = "https://github.com/$REPO/releases/latest"
    const val NOTICES = "https://raw.githubusercontent.com/$REPO/main/status/notices.json"

    /** The FastCompute website. Store builds open it when the phone has no app store that can show the app's page. */
    const val WEBSITE = "https://ishaanplaysz.github.io/FastCompute/"

    /** The website page that says how to delete a FastCompute account and its data (Me > Delete my account). */
    const val DELETE_ACCOUNT = "${WEBSITE}delete-account.html"

    /** Store builds: this app's page in the phone's app store (Google Play on most phones). */
    fun storePage(packageName: String): String = "market://details?id=$packageName"

    /** The release-signing public key (X.509 SubjectPublicKeyInfo, EC P-256). */
    const val PUBLIC_KEY =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEhZNRXe8bPBPovaCV37RXjBIs622p1G49MAOdRLacjLwgCPvhWdzJc0SU0RRFLZmBR10xH37iGA8hFnfAlNwEEw=="

    fun publicKey(base64: String = PUBLIC_KEY): PublicKey =
        KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(Base64.getDecoder().decode(base64)))

    /** True only when [signatureBase64] is a valid signature of exactly [data] by [key]. */
    fun verify(data: ByteArray, signatureBase64: String, key: PublicKey = publicKey()): Boolean = try {
        val sig = Base64.getMimeDecoder().decode(signatureBase64.trim())
        Signature.getInstance("SHA256withECDSA").run {
            initVerify(key)
            update(data)
            verify(sig)
        }
    } catch (e: Exception) {
        false
    }

    fun downloadUrl(m: UpdateManifest): String = "https://github.com/$REPO/releases/download/${m.tag}/${m.androidFile}"

    fun sha256Hex(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    /** GET with redirects (GitHub sends release files from another https host). Blocking: call from Dispatchers.IO. */
    fun get(url: String, maxBytes: Int): Pair<Int, ByteArray> {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 30_000
            conn.instanceFollowRedirects = true
            conn.useCaches = false
            val status = conn.responseCode
            if (status != 200) return status to ByteArray(0)
            val out = java.io.ByteArrayOutputStream()
            conn.inputStream.use { input ->
                val buf = ByteArray(16 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (out.size() + n > maxBytes) throw IOException("too large")
                    out.write(buf, 0, n)
                }
            }
            return status to out.toByteArray()
        } finally {
            conn.disconnect()
        }
    }

    /**
     * Downloads the APK into [target], checking the size on the way and the SHA-256 at the end. Returns null when it
     * is good, or plain words saying what went wrong (the file is deleted then).
     */
    fun download(m: UpdateManifest, target: File, progress: (Long) -> Unit = {}): String? {
        target.parentFile?.mkdirs()
        target.delete()
        val conn = URL(downloadUrl(m)).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 60_000
            conn.instanceFollowRedirects = true
            if (conn.responseCode != 200) return "The update could not be downloaded. Please try again later."
            var total = 0L
            target.outputStream().use { out ->
                conn.inputStream.use { input ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        total += n
                        if (total > m.androidSize) {
                            target.delete()
                            return "The update file was not the right size. Nothing was installed."
                        }
                        out.write(buf, 0, n)
                        progress(total)
                    }
                }
            }
            if (total != m.androidSize || !sha256Hex(target).equals(m.androidSha256, ignoreCase = true)) {
                target.delete()
                return "The update file did not pass the safety check. Nothing was installed."
            }
            return null
        } catch (e: IOException) {
            target.delete()
            return "The update could not be downloaded. Check your internet connection."
        } finally {
            conn.disconnect()
        }
    }
}

/** The signed latest.json (only made after the signature checked out). */
data class UpdateManifest(
    val version: String,
    val tag: String,
    val notes: String?,
    val minSupported: String?,
    val androidFile: String,
    val androidSize: Long,
    val androidSha256: String,
    val androidVersionCode: Int,
) {
    companion object {
        /** Null when something needed is missing or looks wrong. */
        fun parse(raw: String): UpdateManifest? = try {
            val o = JSONObject(raw)
            val a = o.optJSONObject("android")
            val version = o.str("version")
            val tag = o.str("tag")
            val file = a?.str("file")
            val size = a?.long("size")
            val sha = a?.str("sha256")
            val code = a?.long("versionCode")?.toInt()
            if (version == null || tag == null || file == null || size == null || size <= 0 || sha == null || code == null) {
                null
            } else if (!Regex("^[A-Za-z0-9._-]+\\.apk$").matches(file) || !Regex("^[A-Za-z0-9._-]+$").matches(tag) ||
                !Regex("^[0-9a-fA-F]{64}$").matches(sha)
            ) {
                null // only plain file names and tags may go into the download address
            } else {
                UpdateManifest(version, tag, o.str("notes"), o.str("minSupported"), file, size, sha, code)
            }
        } catch (e: Exception) {
            null
        }

        /**
         * Offer this update? Only when it is newer than the app ([installedCode]) and the hub already knows this version
         * ([hubLatest] >= version: the hub is always updated first). No hub answer: no offer yet.
         */
        fun shouldOffer(m: UpdateManifest, installedCode: Int, hubLatest: String?): Boolean =
            m.androidVersionCode > installedCode && hubLatest != null && AppVersion.compare(hubLatest, m.version) >= 0
    }
}

/** A "known problem" banner from status/notices.json. Plain text only. */
data class Notice(val id: String, val warn: Boolean, val text: String) {
    companion object {
        /** The notices for [appVersion] (from/to are an optional version range). Bad or missing parts are skipped. */
        fun parseList(raw: String, appVersion: String): List<Notice> = try {
            val a = JSONObject(raw).optJSONArray("notices") ?: return emptyList()
            (0 until a.length()).mapNotNull { i ->
                val o = a.optJSONObject(i) ?: return@mapNotNull null
                val id = o.str("id")?.take(64) ?: return@mapNotNull null
                val text = o.str("text")?.let { plain(it) }?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
                val from = o.str("from")
                val to = o.str("to")
                if (from != null && AppVersion.isOlder(appVersion, from)) return@mapNotNull null
                if (to != null && AppVersion.compare(appVersion, to) > 0) return@mapNotNull null
                Notice(id, o.str("level") == "warn", text)
            }
        } catch (e: Exception) {
            emptyList()
        }

        /** No HTML, no control characters, one paragraph, at most 300 letters. */
        fun plain(s: String): String =
            s.replace(Regex("<[^>]*>"), "").replace(Regex("[\\u0000-\\u001F\\u007F]"), " ").replace(Regex("\\s+"), " ").trim().take(300)
    }
}
