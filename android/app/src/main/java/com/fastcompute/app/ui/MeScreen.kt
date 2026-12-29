package com.fastcompute.app.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fastcompute.app.BuildConfig
import com.fastcompute.app.R
import com.fastcompute.app.auth.SignInException
import com.fastcompute.app.data.Account
import com.fastcompute.app.data.Describe
import com.fastcompute.app.data.Format
import com.fastcompute.app.data.HostingItem
import com.fastcompute.app.data.Kinds
import com.fastcompute.app.data.Pay
import com.fastcompute.app.data.Profile
import com.fastcompute.app.data.RentingItem
import com.fastcompute.app.data.SharingItem
import com.fastcompute.app.data.States
import com.fastcompute.app.data.TrustEvent
import com.fastcompute.app.data.Updates
import com.fastcompute.app.ui.theme.Corners
import com.fastcompute.app.ui.theme.Digits
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap

private const val DOT = " \u00B7 "

@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun MeScreen(vm: AppViewModel, openDeveloper: (() -> Unit)?, openHistory: () -> Unit, openTerms: () -> Unit, openLicenses: () -> Unit, openHelp: () -> Unit) {
    LaunchedEffect(Unit) { vm.refreshAccount() }
    val context = LocalContext.current
    val account = vm.account
    val profile = account.profile
    val overview = account.overview
    var confirmRemove by rememberSaveable { mutableStateOf<String?>(null) }
    var reporting by rememberSaveable { mutableStateOf<String?>(null) }
    val report: (String) -> Unit = {
        vm.clearTicket()
        reporting = it
    }
    var confirmSignOut by rememberSaveable { mutableStateOf<String?>(null) }
    var confirmDelete by rememberSaveable { mutableStateOf<String?>(null) }

    Column(Modifier.fillMaxSize()) {
        ScreenHeader(
            title = "Me",
            subtitle = updatedText(account.updatedAt),
            onRefresh = { vm.refreshAccount() },
            refreshing = account.loading,
            onLongPressTitle = openDeveloper,
        )
        PageList(Modifier.testTag("me_list")) {
            account.error?.let { item { Banner(it, Fc.Danger) } }
            if (account.overviewNeedsUpdate) {
                item { Banner("The hub needs an update to show your rentals and sharing.", modifier = Modifier.testTag("hub_needs_update")) }
            }
            item { ProfileCard(vm.current, profile) }
            if (profile != null && vm.publicNameSupported) item { PublicNameCard(vm, profile) }
            if (profile != null && (profile.trust != null || profile.trustByKind.isNotEmpty())) item { TrustCard(profile, account.trustEvents) }

            if (overview != null) {
                // Waiting for a host's yes, or running now; finished rentals are in the History tab.
                val renting = overview.renting?.filter { States.isLive(it.state) || States.isWaiting(it.state) }
                if (renting != null) {
                    item { SectionTitle("My rentals", Modifier.testTag("rentals_title")) }
                    if (renting.isEmpty()) {
                        item { EmptyState("You are not renting anything right now", icon = R.drawable.ic_computer) }
                    } else {
                        items(renting) { RentingCard(it, onReport = report) }
                    }
                }
                // Old "Share a part" shares that are turned off are leftovers of older PC apps: not shown.
                val sharing = overview.sharing?.filter { Kinds.isWholeShare(it.shareAs) || it.active != false }
                // Requests for my computers wait on the Market tab, with Yes / No.
                val hosting = overview.hosting?.filter { States.isLive(it.state) }
                if (sharing != null || hosting != null) {
                    item { SectionTitle("My sharing", Modifier.testTag("my_sharing_title")) }
                    if (sharing.isNullOrEmpty() && hosting.isNullOrEmpty()) {
                        item {
                            EmptyState(
                                "You are not sharing anything yet",
                                body = "Share from the FastCompute app on your PC.",
                                icon = R.drawable.ic_computer,
                            )
                        }
                    }
                    sharing?.let { list -> items(list) { SharingCard(it) } }
                    if (!hosting.isNullOrEmpty()) {
                        item { Muted("Used by renters right now", Modifier.testTag("hosting_title")) }
                        items(hosting) { HostingCard(it, onReport = report) }
                    }
                }
                item {
                    NavGroup {
                        NavRow("See my finished rentals", "The last 7 days, as renter and as host", R.drawable.ic_history, "open_history", openHistory, first = true)
                    }
                }
            } else if (profile == null && account.error == null) {
                item { LoadingCards(count = 2) }
            }

            item { AccountsCard(vm, onRemove = { confirmRemove = it }, onSignOut = { confirmSignOut = it }) }
            vm.updateOffer?.let { m -> item { UpdateRow(m, onOpen = { vm.reopenUpdate() }) } }
            item {
                NavGroup {
                    TermsRow(vm.termsVersion, profile?.termsAcceptedAt, openTerms)
                    PrivacyChoicesRow(vm)
                    NavRow("Help", "Questions and answers, report a problem, write to us", R.drawable.ic_help, "open_help", openHelp)
                    NavRow("Join our Discord", null, R.drawable.ic_chat, "join_discord", { openDiscord(context, vm.discordInvite) }, badge = "FREE CREDIT GIVEAWAYS")
                    NavRow("Open-source licenses", "The programs FastCompute is built with", R.drawable.ic_code, "open_licenses", openLicenses)
                    NavRow(
                        "Delete my account", "Your account, files and credits go away for good", R.drawable.ic_delete, "open_delete_account",
                        onClick = {
                            vm.clearDeleteAccountError()
                            confirmDelete = vm.current?.key
                        },
                        iconColor = Fc.Danger,
                    )
                }
            }
            item {
                val hub = if (vm.hubConfig.isLocal) "Local test hub (${vm.hubConfig.url})" else "FastCompute hub"
                Muted("$hub${DOT}version ${BuildConfig.VERSION_NAME}", Modifier.fillMaxWidth().padding(top = Gap.Small), small = true, textAlign = TextAlign.Center)
            }
        }
    }

    reporting?.let { id -> ReportUserDialog(vm, id, onClose = { reporting = null; vm.clearTicket() }) }

    // "Sign out" asks first: after switching accounts the screen moves, and a quick second tap must not sign out.
    val signingOut = confirmSignOut?.takeIf { it == vm.current?.key }?.let { vm.current }
    LaunchedEffect(signingOut == null) { if (signingOut == null) confirmSignOut = null }
    if (signingOut != null) {
        AlertDialog(
            modifier = DialogTags,
            onDismissRequest = { confirmSignOut = null },
            containerColor = Fc.Raised,
            titleContentColor = Fc.Text,
            textContentColor = Fc.Muted,
            shape = Corners.Dialog,
            title = { Text("Sign out of ${signingOut.displayName}?", modifier = Modifier.semantics { testTagsAsResourceId = true }.testTag("sign_out_title")) },
            text = { Text("This only signs you out on this phone. Rentals started on a PC keep running.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmSignOut = null
                        if (vm.current?.key == signingOut.key) vm.signOut()
                    },
                    modifier = Modifier.heightIn(min = 48.dp).semantics { testTagsAsResourceId = true }.testTag("confirm_sign_out"),
                ) { Text("Sign out", color = Fc.DangerText, style = MaterialTheme.typography.labelLarge) }
            },
            dismissButton = {
                TextButton(
                    onClick = { confirmSignOut = null },
                    modifier = Modifier.heightIn(min = 48.dp).semantics { testTagsAsResourceId = true }.testTag("cancel_sign_out"),
                ) { Text("Stay signed in", color = Fc.Text, style = MaterialTheme.typography.labelLarge) }
            },
        )
    }

    val deleting = confirmDelete?.takeIf { it == vm.current?.key }?.let { vm.current }
    LaunchedEffect(deleting == null) { if (deleting == null) confirmDelete = null }
    if (deleting != null) DeleteAccountDialog(vm, deleting, onClose = { confirmDelete = null })

    val removing = confirmRemove?.let { key -> vm.accounts.firstOrNull { it.key == key } }
    // The account went away by itself (for example signed out elsewhere): forget the question.
    LaunchedEffect(removing == null) { if (removing == null) confirmRemove = null }
    if (removing != null) {
        AlertDialog(
            modifier = DialogTags,
            onDismissRequest = { confirmRemove = null },
            containerColor = Fc.Raised,
            titleContentColor = Fc.Text,
            textContentColor = Fc.Muted,
            shape = Corners.Dialog,
            title = { Text("Remove ${removing.displayName}?") },
            text = { Text("This account is removed from this phone. You can add it again any time.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmRemove = null
                        vm.removeAccount(removing.key)
                    },
                    // A dialog is its own window: its test tags need their own switch.
                    modifier = Modifier.heightIn(min = 48.dp).semantics { testTagsAsResourceId = true }.testTag("confirm_remove"),
                ) { Text("Remove", color = Fc.DangerText, style = MaterialTheme.typography.labelLarge) }
            },
            dismissButton = {
                TextButton(
                    onClick = { confirmRemove = null },
                    modifier = Modifier.heightIn(min = 48.dp).semantics { testTagsAsResourceId = true }.testTag("cancel_remove"),
                ) { Text("Keep", color = Fc.Text, style = MaterialTheme.typography.labelLarge) }
            },
        )
    }
}

@Composable
private fun ProfileCard(current: Account?, profile: Profile?) {
    val name = profile?.name?.takeIf { it.isNotBlank() } ?: current?.displayName
    val email = profile?.email ?: current?.email
    FcCard(Modifier.testTag("profile_card"), wash = Fc.Accent) {
        Row(Modifier.semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically) {
            Avatar(profile?.avatarUrl ?: current?.avatarUrl, name)
            Spacer(Modifier.width(14.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        name ?: "Loading...",
                        style = MaterialTheme.typography.titleLarge,
                        color = Fc.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        onTextLayout = logIfCut(name ?: ""),
                        modifier = Modifier.weight(1f, fill = false).testTag("profile_name"),
                    )
                    if (!profile?.modPermissions.isNullOrEmpty()) {
                        Spacer(Modifier.width(Gap.Small))
                        Pill("MOD", Fc.Accent, Modifier.testTag("mod_badge"))
                    }
                }
                email?.let {
                    Text(
                        it,
                        style = MaterialTheme.typography.bodyMedium,
                        color = Fc.Muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("profile_email"),
                    )
                }
            }
        }
        Spacer(Modifier.height(Gap.Normal))
        Row(horizontalArrangement = Arrangement.spacedBy(Gap.Small)) {
            StatTile(
                "Credits",
                profile?.creditsMicro?.let { Format.credits(it) } ?: "-",
                Modifier.weight(1f),
                valueTag = "me_platform",
                icon = R.drawable.ic_coins,
            )
            profile?.cashHours?.let { hours ->
                StatTile("Bonus hours", Format.hours(hours), Modifier.weight(1f), valueTag = "me_cash_hours", icon = R.drawable.ic_hourglass)
            }
        }
    }
}

/**
 * "Show a username instead of my ID" (hub v10). Off: others see an ID like "Host #30BB". On: they see the username
 * typed here (not the real name). Turning it off removes the username at once.
 */
@Composable
private fun PublicNameCard(vm: AppViewModel, profile: Profile) {
    val saved = profile.publicName
    val state = vm.publicName
    var on by rememberSaveable(saved) { mutableStateOf(saved != null) }
    var text by rememberSaveable(saved) { mutableStateOf(saved.orEmpty()) }
    val focus = LocalFocusManager.current
    val save = {
        focus.clearFocus()
        vm.savePublicName(text)
    }
    FcCard(Modifier.testTag("public_name_card")) {
        Text("Your name for others", style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.semantics { heading() })
        Spacer(Modifier.height(Gap.Tiny))
        Muted(
            if (saved != null) "Others see you as $saved." else "Others see an ID like Host #30BB, not your name.",
            Modifier.testTag("public_name_now"),
            small = true,
        )
        Spacer(Modifier.height(Gap.Small))
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .toggleable(
                    value = on,
                    enabled = !state.saving,
                    role = Role.Switch,
                    onValueChange = { turnOn ->
                        on = turnOn
                        vm.clearPublicNameError()
                        // Turning it off removes the username: others see the ID again.
                        if (!turnOn && saved != null) vm.savePublicName("")
                    },
                )
                .testTag("public_name_switch"),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Show a username instead of my ID", style = MaterialTheme.typography.bodyLarge, color = Fc.Text, modifier = Modifier.weight(1f))
            Spacer(Modifier.width(Gap.Small))
            Switch(
                checked = on,
                onCheckedChange = null,
                enabled = !state.saving,
                colors = SwitchDefaults.colors(checkedTrackColor = Fc.AccentEmphasis, uncheckedTrackColor = Fc.Control, uncheckedBorderColor = Fc.Border),
            )
        }
        if (on) {
            Spacer(Modifier.height(Gap.Small))
            OutlinedTextField(
                value = text,
                onValueChange = {
                    if (it.length <= 30) text = it
                    vm.clearPublicNameError()
                },
                label = { Text("Username") },
                supportingText = { Text("3 to 20 letters, numbers or _. Do not use your real name.", modifier = Modifier.testTag("public_name_hint")) },
                singleLine = true,
                isError = state.error != null,
                keyboardOptions = KeyboardOptions(
                    autoCorrectEnabled = false,
                    capitalization = KeyboardCapitalization.None,
                    keyboardType = KeyboardType.Ascii,
                    imeAction = ImeAction.Done,
                ),
                keyboardActions = KeyboardActions(onDone = { if (!state.saving) save() }),
                shape = Corners.Control,
                colors = OutlinedTextFieldDefaults.colors(
                    focusedTextColor = Fc.Text,
                    unfocusedTextColor = Fc.Text,
                    focusedBorderColor = Fc.Accent,
                    unfocusedBorderColor = Fc.Border,
                    focusedLabelColor = Fc.AccentText,
                    unfocusedLabelColor = Fc.Muted,
                    focusedSupportingTextColor = Fc.Muted,
                    unfocusedSupportingTextColor = Fc.Muted,
                    cursorColor = Fc.Accent,
                    focusedContainerColor = Fc.Background,
                    unfocusedContainerColor = Fc.Background,
                ),
                modifier = Modifier.fillMaxWidth().testTag("public_name_field"),
            )
            state.error?.let {
                Spacer(Modifier.height(Gap.Tiny))
                Banner(it, Fc.Danger, Modifier.testTag("public_name_error"))
            }
            Spacer(Modifier.height(Gap.Small))
            PrimaryButton(
                if (state.saving) "Saving..." else "Save",
                onClick = { save() },
                enabled = !state.saving && text.trim().isNotEmpty() && text.trim() != saved,
                busy = state.saving,
                modifier = Modifier.fillMaxWidth().testTag("public_name_save"),
            )
        } else if (state.error != null) {
            Spacer(Modifier.height(Gap.Small))
            Banner(state.error, Fc.Danger, Modifier.testTag("public_name_error"))
        }
    }
}

/** "Terms and Privacy": read them again at any time. */
@Composable
private fun TermsRow(version: String?, agreedAt: Long?, onOpen: () -> Unit) {
    val line = listOfNotNull(
        version?.let { "Version $it" },
        agreedAt?.let { "you agreed " + Format.dayAndTime(it, System.currentTimeMillis()) },
    ).joinToString(DOT)
    NavRow("Terms and Privacy", line.ifEmpty { null }, R.drawable.ic_document, "open_terms", onOpen, first = true)
}

/** One question before the account goes for good. The hub deletes it; the website page is the second way. */
@Composable
private fun DeleteAccountDialog(vm: AppViewModel, account: Account, onClose: () -> Unit) {
    val context = LocalContext.current
    val state = vm.deleteAccount
    AlertDialog(
        modifier = DialogTags,
        onDismissRequest = { if (!state.deleting) onClose() },
        containerColor = Fc.Raised,
        titleContentColor = Fc.Text,
        textContentColor = Fc.Muted,
        shape = Corners.Dialog,
        title = { Text("Delete your account for good?", modifier = Modifier.testTag("delete_account_title")) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(account.email ?: account.displayName, color = Fc.Text)
                Spacer(Modifier.height(Gap.Small))
                Text("Your account, files and credits will be gone for good. What you rent or share stops.")
                Spacer(Modifier.height(Gap.Small))
                Text("A scrambled code stays, so nobody can take the free gift twice.")
                state.error?.let {
                    Spacer(Modifier.height(Gap.Medium))
                    Banner(it, Fc.Danger, Modifier.testTag("delete_account_error"))
                }
                QuietButton(
                    "Or use our website",
                    onClick = { openDeleteAccount(context, vm.supportEmail) },
                    enabled = !state.deleting,
                    modifier = Modifier.testTag("delete_account_website"),
                )
            }
        },
        confirmButton = {
            TextButton(onClick = { vm.deleteMyAccount() }, enabled = !state.deleting, modifier = Modifier.heightIn(min = 48.dp).testTag("confirm_delete_account")) {
                Text(if (state.deleting) "Deleting..." else "Delete my account", color = Fc.DangerText, style = MaterialTheme.typography.labelLarge)
            }
        },
        dismissButton = {
            TextButton(onClick = onClose, enabled = !state.deleting, modifier = Modifier.heightIn(min = 48.dp).testTag("keep_account")) {
                Text("Keep my account", color = Fc.Text, style = MaterialTheme.typography.labelLarge)
            }
        },
    )
}

/** Our website's page about deleting an account (app stores ask for one too). No web browser: an email instead. */
private fun openDeleteAccount(context: Context, supportEmail: String) {
    try {
        openCustomTab(context, Updates.DELETE_ACCOUNT)
    } catch (noBrowser: SignInException) {
        val mail = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:")).apply {
            putExtra(Intent.EXTRA_EMAIL, arrayOf(supportEmail))
            putExtra(Intent.EXTRA_SUBJECT, "Delete my FastCompute account")
        }
        try {
            context.startActivity(mail)
        } catch (noMailApp: ActivityNotFoundException) {
            // No browser and no email app: Help shows the email address to write to.
        }
    }
}

/** Not in a Custom Tab: this way the Discord app opens the invite when it is installed. */
private fun openDiscord(context: Context, link: String) {
    try {
        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)))
    } catch (noBrowser: ActivityNotFoundException) {
        Toast.makeText(context, "No web browser was found on this phone.", Toast.LENGTH_LONG).show()
    }
}

@Composable
private fun AccountsCard(vm: AppViewModel, onRemove: (String) -> Unit, onSignOut: (String) -> Unit) {
    val current = vm.current
    val busy = vm.signInBusy || vm.actions.signingOut
    FcCard(Modifier.testTag("accounts_card")) {
        Text("Accounts", style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.semantics { heading() })
        Muted("Tap an account to use it.", small = true)
        Spacer(Modifier.height(Gap.Medium))
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            vm.accounts.forEach { a ->
                AccountRow(
                    account = a,
                    usingNow = a.key == current?.key,
                    enabled = !busy,
                    onClick = { vm.switchAccount(a.key) },
                    onRemove = { onRemove(a.key) },
                )
            }
        }
        Spacer(Modifier.height(Gap.Medium))
        SecondaryButton(
            if (vm.signInBusy) "Finish signing in in the browser..." else "Add another account",
            onClick = { vm.askTermsBeforeGoogle() },
            enabled = vm.googleConfigured && !busy,
            icon = if (vm.signInBusy) null else R.drawable.ic_person_add,
            modifier = Modifier.fillMaxWidth().testTag("add_account"),
        )
        if (!vm.googleConfigured) {
            Spacer(Modifier.height(6.dp))
            Muted("Google sign-in is not set up on this build", small = true)
        }
        Spacer(Modifier.height(Gap.Small))
        SecondaryButton(
            text = if (vm.actions.signingOut) "Signing out..." else "Sign out",
            onClick = { current?.let { onSignOut(it.key) } },
            enabled = !vm.signInBusy && current != null,
            busy = vm.actions.signingOut,
            contentColor = Fc.Danger,
            icon = R.drawable.ic_logout,
            modifier = Modifier.fillMaxWidth().testTag("sign_out"),
        )
        Spacer(Modifier.height(Gap.Small))
        Muted("Switching or signing out only changes this phone. Rentals started on a PC keep running.", Modifier.testTag("accounts_note"), small = true)
    }
}

@Composable
private fun AccountRow(account: Account, usingNow: Boolean, enabled: Boolean, onClick: () -> Unit, onRemove: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 60.dp)
            .clip(Corners.Control)
            .background(if (usingNow) Fc.Control else Fc.Background)
            .border(1.dp, if (usingNow) Fc.Accent.copy(alpha = 0.5f) else Fc.Border.copy(alpha = 0.7f), Corners.Control)
            .clickable(enabled = enabled && !usingNow, role = Role.Button, onClick = onClick)
            .padding(start = 10.dp, end = 4.dp, top = Gap.Small, bottom = Gap.Small)
            .testTag(if (usingNow) "account_current" else "account_row"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Avatar(account.avatarUrl, account.displayName, size = 40.dp)
        Spacer(Modifier.width(Gap.Medium))
        Column(Modifier.weight(1f)) {
            Text(
                account.displayName,
                style = MaterialTheme.typography.titleSmall,
                color = Fc.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                onTextLayout = logIfCut(account.displayName),
                modifier = Modifier.testTag("account_name"),
            )
            account.email?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = Fc.Muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Spacer(Modifier.width(Gap.Small))
        if (usingNow) {
            Pill("Using now", Fc.Success, Modifier.padding(end = 6.dp).testTag("using_now"))
        } else {
            QuietButton("Remove", onClick = onRemove, enabled = enabled, modifier = Modifier.testTag("account_remove"))
        }
    }
}

@Composable
private fun TrustCard(profile: Profile, events: List<TrustEvent>?) {
    FcCard(Modifier.testTag("trust_card")) {
        Row(Modifier.semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically) {
            IconTile(R.drawable.ic_shield, Fc.Success, size = 36.dp)
            Spacer(Modifier.width(Gap.Medium))
            Text("Trust Score", style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.weight(1f))
            profile.trust?.let {
                Text(
                    it.toString(),
                    style = MaterialTheme.typography.headlineMedium.merge(Digits),
                    color = if (it > 0) Fc.Success else Fc.Text,
                    modifier = Modifier.testTag("me_trust"),
                )
            }
        }
        Spacer(Modifier.height(Gap.Tiny))
        Muted("Starts at 0 and goes up when you share and rent reliably.", small = true)
        val kinds = (Kinds.ALL + Kinds.RENTER).filter { profile.trustByKind[it] != null }
        if (kinds.isNotEmpty()) {
            Spacer(Modifier.height(Gap.Medium))
            // Two per row, so the names fit on small phones too.
            Column(verticalArrangement = Arrangement.spacedBy(Gap.Small)) {
                kinds.chunked(2).forEach { pair ->
                    Row(horizontalArrangement = Arrangement.spacedBy(Gap.Small)) {
                        pair.forEach { kind ->
                            StatTile(Kinds.label(kind), profile.trustByKind[kind].toString(), Modifier.weight(1f).testTag("trust_$kind"))
                        }
                        if (pair.size == 1) Box(Modifier.weight(1f))
                    }
                }
            }
        }
        // Why it changed lately, in plain words (the newest 5).
        val recent = events.orEmpty().take(5)
        if (recent.isNotEmpty()) {
            Spacer(Modifier.height(Gap.Medium))
            HorizontalDivider(color = Fc.Border)
            Spacer(Modifier.height(Gap.Small))
            Muted("Why it changed", small = true)
            val now = System.currentTimeMillis()
            recent.forEach { e ->
                Row(
                    Modifier.fillMaxWidth().padding(top = Gap.Small).semantics(mergeDescendants = true) {}.testTag("trust_event"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            Describe.trustReason(e.reason, e.delta, e.text),
                            style = MaterialTheme.typography.bodyMedium,
                            color = Fc.Text,
                            modifier = Modifier.testTag("trust_event_reason"),
                        )
                        e.at?.let { Muted(Format.dayAndTime(it, now), small = true) }
                    }
                    Spacer(Modifier.width(Gap.Small))
                    Pill(if (e.delta > 0) "+${e.delta}" else e.delta.toString(), if (e.delta > 0) Fc.Success else Fc.Danger)
                }
            }
        }
    }
}

private fun stateColor(state: String?) = when (state) {
    "active", "starting" -> Fc.Success
    "failover", "requested" -> Fc.Warning
    "out_of_credit", "denied" -> Fc.Danger
    else -> Fc.Muted
}

private fun shortState(state: String?) = when (state) {
    "requested" -> "Waiting"
    "starting" -> "Starting"
    "active" -> "Running"
    "failover" -> "Moving"
    "denied" -> "Said no"
    else -> "Finished"
}

/** The top of a rental card: a picture of the kind, the title and the state ("Running"). */
@Composable
private fun CardTop(kind: String?, title: String, state: String?) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        IconTile(kindIcon(kind), stateColor(state), size = 36.dp)
        Spacer(Modifier.width(Gap.Medium))
        Text(title, style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.weight(1f))
        if (state != null) {
            Spacer(Modifier.width(Gap.Small))
            Pill(shortState(state), stateColor(state))
        }
    }
}

@Composable
private fun RentingCard(r: RentingItem, onReport: (String) -> Unit) {
    FcCard(Modifier.testTag("rental_card")) {
        Column(Modifier.semantics(mergeDescendants = true) {}) {
            CardTop(r.kind, Kinds.purposeLabel(r.kind, r.purpose), r.state)
            Spacer(Modifier.height(Gap.Small))
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (r.hostOnline != null) {
                    Dot(if (r.hostOnline) Fc.Success else Fc.Muted, 8.dp, if (r.hostOnline) "Online" else "Offline")
                    Spacer(Modifier.width(6.dp))
                }
                Text("From " + Format.host(r.host, r.hostName), style = MaterialTheme.typography.bodyLarge, color = Fc.Text)
                r.hostTrust?.let {
                    Spacer(Modifier.width(Gap.Small))
                    Muted("Trust $it", small = true)
                }
            }
            Describe.amounts(r.spec)?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = Fc.Text) }
            // The host gave notice: say when they leave (until the move starts).
            if (r.quitAt != null && r.state != "failover" && States.isLive(r.state)) {
                Spacer(Modifier.height(Gap.Small))
                Text(
                    Describe.quitNotice(r.host, r.quitAt, Describe.Role.RENTER, moves = Describe.movesWhenHostLeaves(r.kind, r.purpose), hostName = r.hostName, payWith = r.payWith),
                    style = MaterialTheme.typography.bodyMedium,
                    color = Fc.Warning,
                    modifier = Modifier.testTag("quit_notice"),
                )
            }
            // The pill says the state; waiting and "moving to another host" need more words.
            if (r.priceOk == false) {
                Spacer(Modifier.height(Gap.Tiny))
                Text(
                    Describe.priceQuestion(r.priceBeforeMicro, r.priceAfterMicro),
                    style = MaterialTheme.typography.bodyMedium,
                    color = Fc.Warning,
                    modifier = Modifier.testTag("price_question"),
                )
            } else if (r.state == "failover" || States.isWaiting(r.state)) {
                Spacer(Modifier.height(Gap.Tiny))
                Text(
                    Describe.rentalState(r.state, r.payWith),
                    style = MaterialTheme.typography.bodyMedium,
                    color = stateColor(r.state),
                    modifier = Modifier.testTag("rental_state"),
                )
            }
            val pay = when {
                Pay.isCashHours(r.payWith) -> Describe.payLine(r.payWith, r.state, Describe.Role.RENTER, r.hoursUsed)
                Pay.isCredits(r.payWith) -> r.chargedMicro?.takeIf { it > 0 }?.let { "Paid so far: ${Format.price(it)} credits" }
                else -> null
            }
            pay?.let {
                Spacer(Modifier.height(Gap.Tiny))
                Muted(it, Modifier.testTag("rental_pay"), small = true)
            }
        }
        r.rentalId?.let { ReportButton(it, onReport) }
    }
}

/** "Report" under one of my rentals (the hub finds the other side; they never learn who reported them). */
@Composable
private fun ReportButton(rentalId: String, onReport: (String) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(top = Gap.Tiny), horizontalArrangement = Arrangement.End) {
        QuietButton("Report", onClick = { onReport(rentalId) }, icon = R.drawable.ic_flag, modifier = Modifier.testTag("report_user"))
    }
}

@Composable
private fun SharingCard(s: SharingItem) {
    FcCard(Modifier.semantics(mergeDescendants = true) {}.testTag("sharing_card")) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconTile(kindIcon(s.kind), if (s.online == false) Fc.Muted else Fc.AccentText, size = 36.dp)
            Spacer(Modifier.width(Gap.Medium))
            if (s.online != null) {
                Dot(if (s.online) Fc.Success else Fc.Muted, 8.dp, if (s.online) "Online" else "Offline")
                Spacer(Modifier.width(Gap.Small))
            }
            Text(
                s.deviceName?.takeIf { it.isNotBlank() } ?: Format.host(s.device),
                style = MaterialTheme.typography.titleMedium,
                color = Fc.Text,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                onTextLayout = logIfCut(s.deviceName ?: ""),
            )
            s.active?.let {
                Spacer(Modifier.width(Gap.Small))
                Pill(if (it) "Sharing" else "Paused", if (it) Fc.Success else Fc.Muted)
            }
        }
        Spacer(Modifier.height(Gap.Small))
        val where = listOfNotNull(Kinds.shareLabel(s.kind, s.shareAs), s.device?.let { Format.host(it) }, if (s.online == false) "offline" else null)
        Text(where.joinToString(DOT), style = MaterialTheme.typography.bodyMedium, color = Fc.Text)
        Describe.amounts(s.cap)?.let { Muted("Shared: $it", small = true) }
        Describe.amounts(s.used?.filterValues { it > 0 })?.let { Muted("In use: $it", small = true) }
        if (s.acceptCashHours == true && s.kind != Kinds.STORAGE) Muted("Takes Bonus hours (you say yes first)", small = true)
    }
}

@Composable
private fun HostingCard(h: HostingItem, onReport: (String) -> Unit) {
    FcCard(Modifier.testTag("hosting_card")) {
        Column(Modifier.semantics(mergeDescendants = true) {}) {
            CardTop(h.kind, Kinds.purposeLabel(h.kind, h.purpose) + if (h.role == "standby") " (backup)" else "", h.state)
            Spacer(Modifier.height(Gap.Small))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(Format.renter(h.renter, h.renterName), style = MaterialTheme.typography.bodyLarge, color = Fc.Text)
                h.renterTrust?.let {
                    Spacer(Modifier.width(Gap.Small))
                    Muted("Trust $it", small = true)
                }
            }
            Describe.amounts(h.spec)?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = Fc.Text) }
            if (h.quitAt != null && h.state != "failover" && h.role != "standby") {
                Spacer(Modifier.height(Gap.Small))
                Text(
                    Describe.quitNotice(h.device, h.quitAt, Describe.Role.HOST, moves = Describe.movesWhenHostLeaves(h.kind, h.purpose)),
                    style = MaterialTheme.typography.bodyMedium,
                    color = Fc.Warning,
                    modifier = Modifier.testTag("quit_notice"),
                )
            }
            val details = listOfNotNull(
                h.device?.let { "On " + Format.host(it) },
                if (Pay.isCashHours(h.payWith)) "Paid with Bonus hours \u00B7 you get Trust Score"
                else h.earnedMicro?.takeIf { it > 0 }?.let { "Earned ${Format.price(it)} credits" },
            )
            if (details.isNotEmpty()) {
                Spacer(Modifier.height(Gap.Tiny))
                Muted(details.joinToString(DOT), small = true)
            }
        }
        h.rentalId?.let { ReportButton(it, onReport) }
    }
}
