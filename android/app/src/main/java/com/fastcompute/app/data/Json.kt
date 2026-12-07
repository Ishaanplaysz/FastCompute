package com.fastcompute.app.data

import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

/** Lenient JSON readers: a missing or null field becomes null (older hubs may not send every field). */
object Json {
    fun parse(text: String): Any? = if (text.isBlank()) null else JSONTokener(text).nextValue()
}

fun JSONObject.str(key: String): String? {
    val v = opt(key)
    return when (v) {
        null, JSONObject.NULL -> null
        is String -> v
        is Number, is Boolean -> v.toString()
        else -> null
    }
}

fun JSONObject.long(key: String): Long? {
    val v = opt(key)
    return when (v) {
        is Number -> v.toLong()
        is String -> v.toLongOrNull() ?: v.toDoubleOrNull()?.toLong()
        else -> null
    }
}

fun JSONObject.double(key: String): Double? {
    val v = opt(key)
    return when (v) {
        is Number -> v.toDouble()
        is String -> v.toDoubleOrNull()
        else -> null
    }
}

fun JSONObject.bool(key: String): Boolean? {
    val v = opt(key)
    return when (v) {
        is Boolean -> v
        is String -> when (v.lowercase()) {
            "true" -> true
            "false" -> false
            else -> null
        }
        else -> null
    }
}

fun JSONObject.obj(key: String): JSONObject? = opt(key) as? JSONObject

fun JSONObject.arr(key: String): JSONArray? = opt(key) as? JSONArray

fun JSONArray.objects(): List<JSONObject> = (0 until length()).mapNotNull { optJSONObject(it) }
