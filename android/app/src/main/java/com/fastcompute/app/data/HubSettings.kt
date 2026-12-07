package com.fastcompute.app.data

import android.content.Context
import com.fastcompute.app.BuildConfig

data class HubConfig(val url: String, val apiKey: String, val isLocal: Boolean)

/** Which hub the app talks to. Release builds always use the FastCompute hub on Supabase. */
class HubSettings(context: Context) {
    private val prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE)

    /** Only debug builds can switch to the local test hub (Developer screen). */
    val canUseLocalHub: Boolean get() = BuildConfig.DEBUG

    fun current(): HubConfig {
        if (canUseLocalHub && prefs.getBoolean(KEY_LOCAL, false)) {
            val url = prefs.getString(KEY_LOCAL_URL, null)?.takeIf { isValidUrl(it) } ?: LOCAL_URL
            return HubConfig(url.trimEnd('/'), LOCAL_KEY, true)
        }
        return HubConfig(PRODUCTION_URL, PRODUCTION_KEY, false)
    }

    fun useProduction() {
        prefs.edit().putBoolean(KEY_LOCAL, false).apply()
    }

    fun useLocal(url: String) {
        require(canUseLocalHub) { "the local test hub is only available in debug builds" }
        require(isValidUrl(url)) { "Enter an address like http://10.0.2.2:8799" }
        prefs.edit().putBoolean(KEY_LOCAL, true).putString(KEY_LOCAL_URL, url.trim().trimEnd('/')).apply()
    }

    companion object {
        // The public FastCompute hub (same as engine/defaults.js). The publishable key is public by design.
        const val PRODUCTION_URL = "https://sdnypykulblmaeqqhjkp.supabase.co"
        const val PRODUCTION_KEY = "sb_publishable_ls7RQvrIUF85Y-zV9t5zzA_zIXU_Hq0"
        // The PC's 127.0.0.1 as seen from the Android emulator.
        const val LOCAL_URL = "http://10.0.2.2:8799"
        private const val LOCAL_KEY = "local-test-hub"
        private const val KEY_LOCAL = "use_local_hub"
        private const val KEY_LOCAL_URL = "local_hub_url"

        /** The API key for a hub address (accounts remember which hub they belong to). */
        fun keyFor(url: String): String = if (url == PRODUCTION_URL) PRODUCTION_KEY else LOCAL_KEY

        fun isValidUrl(url: String): Boolean =
            Regex("^https?://[A-Za-z0-9.\\-]+(:\\d{1,5})?/?$").matches(url.trim())
    }
}
