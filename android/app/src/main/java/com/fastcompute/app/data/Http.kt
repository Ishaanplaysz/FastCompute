package com.fastcompute.app.data

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

class HttpResult(val status: Int, val body: String)

/** Tiny HTTP helper on HttpURLConnection (blocking: call it from Dispatchers.IO). */
object Http {
    private const val MAX_RESPONSE = 4 * 1024 * 1024

    fun post(url: String, body: String, contentType: String, headers: Map<String, String> = emptyMap()): HttpResult {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 15_000
            conn.readTimeout = 20_000
            conn.instanceFollowRedirects = false
            conn.useCaches = false
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", contentType)
            conn.setRequestProperty("Accept", "application/json")
            for ((k, v) in headers) conn.setRequestProperty(k, v)
            val bytes = body.toByteArray(Charsets.UTF_8)
            conn.setFixedLengthStreamingMode(bytes.size)
            conn.outputStream.use { it.write(bytes) }
            val status = conn.responseCode
            val stream = if (status >= 400) conn.errorStream else conn.inputStream
            val text = stream?.use { String(readLimited(it, MAX_RESPONSE), Charsets.UTF_8) } ?: ""
            return HttpResult(status, text)
        } finally {
            conn.disconnect()
        }
    }

    /** Downloads a small image (e.g. a profile picture). HTTPS only. Throws IOException with the reason. */
    fun getImage(url: String, maxBytes: Int): ByteArray {
        if (!url.startsWith("https://")) throw IOException("not an https address")
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 20_000
            conn.instanceFollowRedirects = true
            val status = conn.responseCode
            if (status != 200) throw IOException("HTTP $status")
            val type = conn.contentType ?: ""
            if (!type.startsWith("image/")) throw IOException("not an image ($type)")
            return conn.inputStream.use { readLimited(it, maxBytes) }
        } finally {
            conn.disconnect()
        }
    }

    private fun readLimited(input: InputStream, max: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            if (out.size() + n > max) throw IOException("response too large")
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }
}
