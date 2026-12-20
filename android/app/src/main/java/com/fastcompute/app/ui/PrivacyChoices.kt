package com.fastcompute.app.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.runtime.Composable
import com.fastcompute.app.R

/**
 * Me > "Privacy choices": only shown when Google's privacy form says people must be able to change their answer
 * (for example in the EEA, the UK and Switzerland). Opens Google's form again.
 */
@Composable
fun PrivacyChoicesRow(vm: AppViewModel) {
    val consent = vm.ads.consent
    if (!consent.privacyOptionsRequired) return
    val activity = LocalActivity.current ?: return
    NavRow("Privacy choices", "Change your choices about ads", R.drawable.ic_shield, "open_privacy_choices", { consent.showPrivacyOptions(activity) })
}
