package com.fastcompute.app

import android.app.Application
import com.fastcompute.app.ads.RewardedAds
import com.fastcompute.app.data.AccountStore
import com.fastcompute.app.data.HubClient
import com.fastcompute.app.data.HubSettings

/** Holds the few app-wide objects (no dependency-injection library needed for an app this small). */
class FastComputeApp : Application() {
    lateinit var settings: HubSettings
        private set
    lateinit var hub: HubClient
        private set
    lateinit var ads: RewardedAds
        private set

    override fun onCreate() {
        super.onCreate()
        settings = HubSettings(this)
        val s = settings
        hub = HubClient({ s.current() }, AccountStore.open(this))
        ads = RewardedAds(this)
    }
}
