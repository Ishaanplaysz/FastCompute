package com.fastcompute.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import com.fastcompute.app.BuildConfig
import com.fastcompute.app.R
import com.fastcompute.app.data.HubSettings
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap

/** Debug builds only: switch to the local test hub and sign in with just a name (for automated tests). */
@Composable
fun DeveloperScreen(vm: AppViewModel, onClose: () -> Unit) {
    val focus = LocalFocusManager.current
    val context = LocalContext.current
    var url by rememberSaveable { mutableStateOf(if (vm.hubConfig.isLocal) vm.hubConfig.url else HubSettings.LOCAL_URL) }
    var name by rememberSaveable { mutableStateOf("Test Phone") }
    // Closes by itself after a successful test login (also when another account was signed in already).
    val login = {
        focus.clearFocus()
        vm.devLogin(name, onDone = onClose)
    }

    Column(
        Modifier
            .fillMaxSize()
            .systemBarsPadding()
            .imePadding()
            .testTag("developer_screen"),
    ) {
        TopBar("Developer", onBack = onClose, backTag = "dev_back")
        PageColumn {
            Muted("Only in debug builds. For testing with the local test hub on your PC.")

            FcCard {
                Text("Hub", style = MaterialTheme.typography.titleMedium, color = Fc.Text)
                Spacer(Modifier.height(Gap.Tiny))
                val now = if (vm.hubConfig.isLocal) "Local test hub" else "FastCompute hub (Supabase)"
                Muted("Now: $now", Modifier.testTag("dev_hub_now"))
                Muted(vm.hubConfig.url, small = true)
                Spacer(Modifier.height(Gap.Medium))
                OutlinedTextField(
                    value = url,
                    onValueChange = { url = it },
                    label = { Text("Local test hub address") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = {
                        focus.clearFocus()
                        vm.useLocalHub(url)
                    }),
                    modifier = Modifier.fillMaxWidth().testTag("dev_hub_url"),
                )
                Spacer(Modifier.height(Gap.Tiny))
                Muted("From the emulator, your PC is 10.0.2.2. On a USB phone, run \"adb reverse tcp:8799 tcp:8799\" and use http://127.0.0.1:8799.", small = true)
                Spacer(Modifier.height(Gap.Medium))
                PrimaryButton(
                    "Use local test hub",
                    onClick = {
                        focus.clearFocus()
                        vm.useLocalHub(url)
                    },
                    modifier = Modifier.fillMaxWidth().testTag("dev_use_local"),
                )
                Spacer(Modifier.height(Gap.Small))
                SecondaryButton(
                    "Use FastCompute hub",
                    onClick = { vm.useProductionHub() },
                    modifier = Modifier.fillMaxWidth().testTag("dev_use_production"),
                )
            }

            FcCard {
                Text("Test login (local hub)", style = MaterialTheme.typography.titleMedium, color = Fc.Text)
                Spacer(Modifier.height(Gap.Tiny))
                Muted("Signs in with just a name. Works only with the local test hub. If you are signed in already, the test account is added and used.")
                Spacer(Modifier.height(Gap.Medium))
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("Name") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(
                        autoCorrectEnabled = false,
                        capitalization = KeyboardCapitalization.Words,
                        imeAction = ImeAction.Done,
                    ),
                    keyboardActions = KeyboardActions(onDone = { if (vm.hubConfig.isLocal) login() }),
                    modifier = Modifier.fillMaxWidth().testTag("dev_name"),
                )
                Spacer(Modifier.height(Gap.Medium))
                PrimaryButton(
                    "Test login",
                    onClick = { login() },
                    enabled = vm.hubConfig.isLocal && !vm.signInBusy,
                    modifier = Modifier.fillMaxWidth().testTag("dev_login"),
                )
                val error = vm.signInError
                if (error != null) {
                    Spacer(Modifier.height(Gap.Small))
                    Banner(error, Fc.Danger)
                }
                vm.current?.let {
                    Spacer(Modifier.height(Gap.Small))
                    Muted("Signed in as ${it.displayName}.", Modifier.testTag("dev_signed_in"))
                }
            }

            FcCard {
                Text("Sign-in page", style = MaterialTheme.typography.titleMedium, color = Fc.Text)
                Spacer(Modifier.height(Gap.Tiny))
                Muted("Shows the page people see in the browser after Google sign-in.")
                Spacer(Modifier.height(Gap.Medium))
                SecondaryButton(
                    "Preview the signed-in page",
                    onClick = { vm.previewSignInPage { url -> openCustomTab(context, url) } },
                    modifier = Modifier.fillMaxWidth().testTag("dev_preview_page"),
                )
            }

            FcCard {
                Text("About this build", style = MaterialTheme.typography.titleMedium, color = Fc.Text)
                Spacer(Modifier.height(Gap.Tiny))
                Muted("Version ${BuildConfig.VERSION_NAME} (${BuildConfig.BUILD_TYPE})")
                Muted(if (vm.googleConfigured) "Google sign-in: set up" else "Google sign-in: not set up on this build")
                Muted(if (BuildConfig.DEBUG) "Ads: Google test ads" else "Ads: real ads (AdMob)")
            }
        }
    }
}
