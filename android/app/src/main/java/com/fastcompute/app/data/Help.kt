package com.fastcompute.app.data

import android.content.Context

/**
 * support/help.txt (bundled as assets/help.txt): a title, a "Version N" line, then blocks
 * "Q: ...\nA: ..." separated by blank lines (an answer may go on over more lines).
 */
data class HelpDoc(val title: String?, val version: String?, val items: List<Item>) {
    data class Item(val question: String, val answer: String)

    companion object {
        const val ASSET = "help.txt"
        const val SUPPORT_EMAIL = "Support.FastCompute@gmail.com"

        fun load(context: Context): HelpDoc? = try {
            context.assets.open(ASSET).use { parse(String(it.readBytes(), Charsets.UTF_8)) }
        } catch (e: Exception) {
            null
        }

        fun parse(raw: String): HelpDoc {
            val text = raw.removePrefix("\uFEFF").replace("\r\n", "\n").replace('\r', '\n')
            val blocks = text.split(Regex("\n\\s*\n")).map { it.trim() }.filter { it.isNotEmpty() }
            var title: String? = null
            var version: String? = null
            val items = ArrayList<Item>()
            for (block in blocks) {
                val lines = block.lines().map { it.trim() }.filter { it.isNotEmpty() }
                if (lines.firstOrNull()?.startsWith("Q:") == true) {
                    val a = lines.indexOfFirst { it.startsWith("A:") }
                    if (a <= 0) continue
                    val q = lines.subList(0, a).joinToString(" ").removePrefix("Q:").trim()
                    val ans = lines.subList(a, lines.size).joinToString(" ").removePrefix("A:").trim()
                    if (q.isNotEmpty() && ans.isNotEmpty()) items += Item(q, ans)
                } else if (items.isEmpty()) {
                    for (l in lines) {
                        val v = Regex("""^Version\s+(\S+)""").find(l)?.groupValues?.get(1)
                        when {
                            v != null -> version = v
                            title == null -> title = l
                        }
                    }
                }
            }
            return HelpDoc(title, version, items)
        }
    }
}

/** The app's own notes (the last 200 lines), only sent with a problem report when the person ticks the box. */
object AppLog {
    private const val MAX = 200
    private val lines = ArrayDeque<String>()
    private val time = java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.US)

    @Synchronized
    fun add(message: String) {
        lines.addLast("${time.format(java.util.Date())} ${message.take(300)}")
        while (lines.size > MAX) lines.removeFirst()
    }

    @Synchronized
    fun text(): String = lines.joinToString("\n")

    @Synchronized
    fun isEmpty(): Boolean = lines.isEmpty()

    @Synchronized
    fun clear() = lines.clear()
}
