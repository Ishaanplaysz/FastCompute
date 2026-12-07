package com.fastcompute.app.auth

/**
 * The page the browser shows after Google sign-in (same design as the FastCompute PC app).
 * No scripts and no outside files: it must pass the loopback page's CSP (default-src 'none'; style-src 'unsafe-inline').
 */
object SignInPage {
    enum class Kind { OK, CANCELLED, ERROR }

    private const val TICK = "M30 52 L44 66 L71 37"
    private const val CROSS = "M34 34 L66 66 M66 34 L34 66"

    private const val HEAD = """<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>FastCompute</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font-family:"Segoe UI Variable Text","Segoe UI",system-ui,-apple-system,Roboto,sans-serif;color:#e6edf3;background:radial-gradient(900px 520px at 15% -10%,rgba(47,129,247,.22),transparent 60%),radial-gradient(800px 520px at 110% 110%,rgba(63,185,80,.16),transparent 60%),#0b0f14}
.card{width:100%;max-width:440px;padding:40px 32px 28px;border-radius:22px;text-align:center;background:linear-gradient(180deg,rgba(28,34,44,.92),rgba(18,22,29,.92));border:1px solid rgba(240,246,252,.10);box-shadow:0 30px 80px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.04);animation:rise .55s cubic-bezier(.2,.8,.2,1) both}
.brand{display:inline-flex;align-items:center;gap:8px;color:#8b949e;font-size:14px;font-weight:600;margin-bottom:28px}
.badge{position:relative;width:96px;height:96px;margin:0 auto 22px}
.halo{position:absolute;inset:0;border-radius:50%;background:rgba(63,185,80,.25);animation:halo 2.4s ease-out .9s infinite}
.badge svg{position:relative;width:96px;height:96px}
.ring{fill:rgba(63,185,80,.12);stroke:#3fb950;stroke-width:4;stroke-dasharray:283;stroke-dashoffset:283;animation:draw .7s ease-out .15s forwards}
.mark{fill:none;stroke:#3fb950;stroke-width:6;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:91;stroke-dashoffset:91;animation:draw .45s ease-out .75s forwards}
.bad .halo{background:rgba(248,81,73,.22)}.bad .ring{fill:rgba(248,81,73,.10);stroke:#f85149}.bad .mark{stroke:#f85149}
h1{margin:0 0 10px;font-size:27px;line-height:1.2;font-weight:700}
.hello{margin:0 0 6px;font-size:18px;color:#c9d1d9}
p{margin:0;font-size:15px;line-height:1.55;color:#8b949e}
.btn{display:block;margin-top:24px;padding:14px 18px;border-radius:12px;background:#2f81f7;color:#fff;font-weight:600;font-size:16px;text-decoration:none}
.foot{margin-top:26px;padding-top:18px;border-top:1px solid rgba(240,246,252,.08);font-size:12.5px;color:#6e7681}
@keyframes rise{from{opacity:0;transform:translateY(14px) scale(.98)}to{opacity:1;transform:none}}
@keyframes draw{to{stroke-dashoffset:0}}
@keyframes halo{0%{transform:scale(.85);opacity:.9}100%{transform:scale(1.6);opacity:0}}
@media (prefers-reduced-motion:reduce){*{animation:none!important}.ring,.mark{stroke-dashoffset:0}.halo{display:none}}
</style></head><body>"""

    private const val BRAND = """<div class="brand"><svg width="20" height="20" viewBox="0 0 64 64" aria-hidden="true"><rect x="2" y="2" width="60" height="60" rx="14" fill="#1f6feb"/><path d="M36.5 10 L17.5 35.5 H30 L26.5 54 L46.5 27.5 H34 Z" fill="#fff"/></svg>FastCompute</div>"""

    private const val FOOT = """<div class="foot">Private by design: other people only see an alias like Host #A7F3.</div></main></body></html>"""

    /** The whole page. [firstName] is only used on the "signed in" page ("Welcome, Ishaan."). */
    fun render(kind: Kind, firstName: String? = null): String {
        val ok = kind == Kind.OK
        val title = when (kind) {
            Kind.OK -> "You're signed in!"
            Kind.CANCELLED -> "Sign-in was cancelled"
            Kind.ERROR -> "Something went wrong"
        }
        val text = when (kind) {
            Kind.OK -> "Go back to FastCompute."
            Kind.CANCELLED -> "You can go back to FastCompute and try again."
            Kind.ERROR -> "Please go back to FastCompute and try again."
        }
        val name = firstName?.trim()?.takeIf { ok && it.isNotEmpty() }
        val hello = if (name != null) """<p class="hello">Welcome, ${escape(name)}.</p>""" else ""
        val link = if (ok) "fastcompute://signed-in" else "fastcompute://open"
        return HEAD +
            """<main class="card ${if (ok) "ok" else "bad"}">""" + BRAND +
            """<div class="badge"><div class="halo"></div><svg viewBox="0 0 100 100" aria-hidden="true"><circle class="ring" cx="50" cy="50" r="45"/><path class="mark" d="${if (ok) TICK else CROSS}"/></svg></div>""" +
            "<h1>$title</h1>" + hello + "<p>$text</p>" +
            """<a class="btn" href="$link">Open FastCompute</a>""" + FOOT
    }

    /** Makes text safe to put inside HTML. */
    fun escape(text: String): String {
        val out = StringBuilder(text.length + 16)
        for (c in text) {
            when (c) {
                '&' -> out.append("&amp;")
                '<' -> out.append("&lt;")
                '>' -> out.append("&gt;")
                '"' -> out.append("&quot;")
                '\'' -> out.append("&#39;")
                else -> out.append(c)
            }
        }
        return out.toString()
    }

    /** "Ishaan" from Google's given_name, or the first word of the full name. */
    fun firstName(givenName: String?, fullName: String?): String? =
        givenName?.trim()?.takeIf { it.isNotEmpty() }?.take(40)
            ?: fullName?.trim()?.split(Regex("\\s+"))?.firstOrNull()?.takeIf { it.isNotEmpty() }?.take(40)
}
