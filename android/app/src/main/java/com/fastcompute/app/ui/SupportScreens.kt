package com.fastcompute.app.ui

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.fastcompute.app.BuildConfig
import com.fastcompute.app.R
import com.fastcompute.app.auth.SignInException
import com.fastcompute.app.data.ConnectionCheck
import com.fastcompute.app.data.Format
import com.fastcompute.app.data.Notice
import com.fastcompute.app.data.UpdateManifest
import com.fastcompute.app.data.Updates
import com.fastcompute.app.ui.theme.Corners
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap
import kotlinx.coroutines.delay

/**
 * A full page with one message in the middle (a picture, a title, the words and the buttons), for things that stop
 * the app: "Please update FastCompute", a ban. It scrolls when the words are long or the phone is small.
 */
@Composable
fun MessagePage(
    icon: Int,
    color: Color,
    title: String,
    titleTag: String,
    modifier: Modifier = Modifier,
    onLongPressTitle: (() -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    BoxWithConstraints(Modifier.fillMaxSize().background(Fc.Background).systemBarsPadding()) {
        Column(
            modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .heightIn(min = maxHeight)
                .padding(horizontal = Gap.Normal, vertical = Gap.Huge),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Column(Modifier.widthIn(max = 520.dp).fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                // The picture in a soft circle with a faint ring of light around it.
                Box(
                    Modifier
                        .size(96.dp)
                        .appear()
                        .drawBehind { drawCircle(color.copy(alpha = 0.07f)) },
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        Modifier
                            .size(68.dp)
                            .clip(CircleShape)
                            .background(Brush.verticalGradient(listOf(color.copy(alpha = 0.22f), color.copy(alpha = 0.08f))))
                            .border(1.dp, color.copy(alpha = 0.3f), CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(painterResource(icon), contentDescription = null, tint = color, modifier = Modifier.size(32.dp))
                    }
                }
                Spacer(Modifier.height(Gap.Normal))
                Text(
                    title,
                    style = MaterialTheme.typography.headlineSmall,
                    color = Fc.Text,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.semantics { heading() }.testTag(titleTag).longPress(onLongPressTitle),
                )
                Spacer(Modifier.height(Gap.Large))
                FcCard(Modifier.appear(delayMillis = 120)) { content() }
            }
        }
    }
}

/** "Please update FastCompute": the hub no longer serves this version. Update now and Help are all that is left. */
@Composable
fun OutOfSupportScreen(vm: AppViewModel, onHelp: () -> Unit, onLongPressTitle: (() -> Unit)?) {
    val context = LocalContext.current
    BackHandler {}
    MessagePage(
        icon = R.drawable.ic_download,
        color = Fc.AccentText,
        title = "Please update FastCompute",
        titleTag = "out_of_support_title",
        modifier = Modifier.testTag("out_of_support_screen"),
        onLongPressTitle = onLongPressTitle,
    ) {
        SelectionContainer {
            Text(vm.outOfSupport.orEmpty(), style = MaterialTheme.typography.bodyLarge, color = Fc.Text, modifier = Modifier.testTag("out_of_support_text"))
        }
        vm.updateOffer?.let {
            Spacer(Modifier.height(Gap.Small))
            Muted("Android V${it.androidVersion} is available.", small = true)
        }
        UpdateProgress(vm)
        Spacer(Modifier.height(Gap.Large))
        PrimaryButton(
            if (vm.update.downloading) "Downloading..." else "Update now",
            onClick = { updateNow(vm, context) },
            busy = vm.update.downloading,
            icon = R.drawable.ic_download,
            modifier = Modifier.fillMaxWidth().testTag("update_now"),
        )
        Spacer(Modifier.height(Gap.Small))
        SecondaryButton("Help", onClick = onHelp, icon = R.drawable.ic_help, modifier = Modifier.fillMaxWidth().testTag("out_of_support_help"))
    }
    InstallPermissionDialog(vm)
}

/** The checked update if there is one; otherwise the release page in the browser. Store builds: the store's page. */
private fun updateNow(vm: AppViewModel, context: Context) {
    if (!BuildConfig.SELF_UPDATE) {
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(Updates.storePage(context.packageName))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: ActivityNotFoundException) {
            openCustomTab(context, Updates.WEBSITE)
        }
        return
    }
    if (vm.updateOffer != null) vm.installUpdate(context) else openCustomTab(context, vm.hubInfo?.download ?: Updates.RELEASES_PAGE)
}

/**
 * View only (hub v15): this version can't rent, share or earn from ads any more, but the rest of the app still works. A
 * calm note at the top of every tab, with Update: the checked update's window when there is one, else like "Update now".
 */
@Composable
fun TooOldToRentShareBanner(vm: AppViewModel) {
    if (!vm.tooOldToRentShare) return
    val context = LocalContext.current
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .background(Fc.tint(Fc.Accent))
                .padding(start = Gap.Normal, end = Gap.Small)
                .testTag("too_old_banner"),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(painterResource(R.drawable.ic_info), contentDescription = null, tint = Fc.AccentText, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(Gap.Medium))
            Text(
                AppViewModel.TOO_OLD_TEXT,
                style = MaterialTheme.typography.bodyMedium,
                color = Fc.Text,
                modifier = Modifier.weight(1f).padding(vertical = Gap.Medium).testTag("too_old_text"),
            )
            Spacer(Modifier.width(Gap.Small))
            QuietButton(
                "Update",
                onClick = {
                    try {
                        if (BuildConfig.SELF_UPDATE && vm.updateOffer != null) vm.reopenUpdate() else updateNow(vm, context)
                    } catch (noBrowser: SignInException) {
                        // No web browser and no store app: nothing can open the download page on this phone.
                    }
                },
                color = Fc.AccentText,
                icon = R.drawable.ic_download,
                modifier = Modifier.testTag("too_old_update"),
            )
        }
        HorizontalDivider(color = Fc.Accent.copy(alpha = 0.4f))
    }
}

@Composable
private fun UpdateProgress(vm: AppViewModel) {
    val u = vm.update
    if (u.downloading) {
        Spacer(Modifier.height(Gap.Medium))
        LinearProgressIndicator(
            progress = { u.progress / 100f },
            modifier = Modifier.fillMaxWidth().height(8.dp).clip(Corners.Pill),
            color = Fc.Accent,
            trackColor = Fc.Control,
            gapSize = 0.dp,
            drawStopIndicator = {},
        )
        Spacer(Modifier.height(Gap.Tiny))
        Muted("Downloading the update: ${u.progress}%", Modifier.testTag("update_progress"), small = true)
    }
    u.error?.let {
        Spacer(Modifier.height(Gap.Medium))
        Banner(it, Fc.Danger, Modifier.testTag("update_error"))
    }
}

/** "FastCompute V0.0.1.5 is ready": what's new, the size, Install now / Later. */
@Composable
fun UpdateDialog(vm: AppViewModel) {
    val m = vm.updateOffer ?: return
    if (vm.updateDismissed && !vm.update.downloading && vm.update.error == null) return
    val context = LocalContext.current
    AlertDialog(
        modifier = DialogTags,
        onDismissRequest = { if (!vm.update.downloading) vm.dismissUpdate() },
        containerColor = Fc.Raised,
        titleContentColor = Fc.Text,
        textContentColor = Fc.Text,
        shape = Corners.Dialog,
        icon = { Icon(painterResource(R.drawable.ic_download), contentDescription = null, tint = Fc.AccentText) },
        title = { Text("FastCompute V${m.androidVersion} is ready", textAlign = TextAlign.Center, modifier = Modifier.testTag("update_title")) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                m.notes?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("update_notes")) }
                Spacer(Modifier.height(Gap.Small))
                Muted("Size: ${Format.number(m.androidSize / 1_048_576.0, 1)} MB", small = true)
                UpdateProgress(vm)
            }
        },
        confirmButton = {
            TextButton(onClick = { vm.installUpdate(context) }, enabled = !vm.update.downloading, modifier = Modifier.heightIn(min = 48.dp).testTag("update_install")) {
                Text(if (vm.update.downloading) "Downloading..." else "Install now", color = Fc.AccentText, style = MaterialTheme.typography.labelLarge)
            }
        },
        dismissButton = {
            TextButton(onClick = { vm.dismissUpdate() }, enabled = !vm.update.downloading, modifier = Modifier.heightIn(min = 48.dp).testTag("update_later")) {
                Text("Later", color = Fc.Text, style = MaterialTheme.typography.labelLarge)
            }
        },
    )
    InstallPermissionDialog(vm)
}

/** Android must allow FastCompute to install apps once: say why, then open that setting. */
@Composable
fun InstallPermissionDialog(vm: AppViewModel) {
    if (!vm.update.needsPermission) return
    val context = LocalContext.current
    AlertDialog(
        modifier = DialogTags,
        onDismissRequest = { vm.closeInstallPermission() },
        containerColor = Fc.Raised,
        titleContentColor = Fc.Text,
        textContentColor = Fc.Text,
        shape = Corners.Dialog,
        title = { Text("Allow FastCompute to install its update") },
        text = {
            Text(
                "Android asks before an app installs anything. On the next screen, turn on \"Allow from this source\", " +
                    "then come back and press Install now again.",
                modifier = Modifier.testTag("install_permission_text"),
            )
        },
        confirmButton = {
            TextButton(onClick = {
                vm.closeInstallPermission()
                try {
                    context.startActivity(
                        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    )
                } catch (e: ActivityNotFoundException) {
                    context.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            }, modifier = Modifier.heightIn(min = 48.dp).testTag("install_permission_open")) {
                Text("Open settings", color = Fc.AccentText, style = MaterialTheme.typography.labelLarge)
            }
        },
        dismissButton = {
            TextButton(onClick = { vm.closeInstallPermission() }, modifier = Modifier.heightIn(min = 48.dp)) {
                Text("Not now", color = Fc.Text, style = MaterialTheme.typography.labelLarge)
            }
        },
    )
}

/** "What's new in V..." once, after an update. */
@Composable
fun WhatsNewDialog(vm: AppViewModel) {
    val (version, notes) = vm.whatsNew ?: return
    AlertDialog(
        modifier = DialogTags,
        onDismissRequest = { vm.closeWhatsNew() },
        containerColor = Fc.Raised,
        titleContentColor = Fc.Text,
        textContentColor = Fc.Text,
        shape = Corners.Dialog,
        icon = { Icon(painterResource(R.drawable.ic_check), contentDescription = null, tint = Fc.Success) },
        title = { Text("What's new in V$version", textAlign = TextAlign.Center, modifier = Modifier.testTag("whats_new_title")) },
        text = { Column(Modifier.verticalScroll(rememberScrollState())) { Text(notes, style = MaterialTheme.typography.bodyMedium) } },
        confirmButton = {
            TextButton(onClick = { vm.closeWhatsNew() }, modifier = Modifier.heightIn(min = 48.dp).testTag("whats_new_ok")) {
                Text("OK", color = Fc.AccentText, style = MaterialTheme.typography.labelLarge)
            }
        },
    )
}

/** Known problems from the FastCompute team: a strip at the very top, plain text, each one can be closed. */
@Composable
fun NoticeBanners(notices: List<Notice>, onDismiss: (String) -> Unit) {
    if (notices.isEmpty()) return
    Column(Modifier.fillMaxWidth()) {
        notices.forEach { n ->
            val color = if (n.warn) Fc.Warning else Fc.Accent
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(Fc.tint(color))
                    .padding(start = Gap.Normal)
                    .testTag("notice_banner"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    painterResource(if (n.warn) R.drawable.ic_warning else R.drawable.ic_info),
                    contentDescription = null,
                    tint = if (n.warn) Fc.Warning else Fc.AccentText,
                    modifier = Modifier.size(20.dp),
                )
                Spacer(Modifier.width(Gap.Medium))
                Text(n.text, style = MaterialTheme.typography.bodyMedium, color = Fc.Text, modifier = Modifier.weight(1f).padding(vertical = Gap.Medium).testTag("notice_text"))
                IconButton(onClick = { onDismiss(n.id) }, modifier = Modifier.testTag("notice_dismiss")) {
                    Icon(painterResource(R.drawable.ic_close), contentDescription = "Close this note", tint = Fc.Muted)
                }
            }
            HorizontalDivider(color = color.copy(alpha = 0.4f))
        }
    }
}

/** Help: questions and answers, "Report a problem" (signed in and supported only) and "Email us". */
@Composable
fun HelpScreen(vm: AppViewModel, canReport: Boolean, onClose: () -> Unit) {
    BackHandler(onBack = onClose)
    val context = LocalContext.current
    val doc = vm.help
    var open by rememberSaveable { mutableIntStateOf(-1) }
    var writing by rememberSaveable { mutableStateOf(false) }
    var text by rememberSaveable { mutableStateOf("") }
    var addNotes by rememberSaveable { mutableStateOf(false) }
    val t = vm.ticket.takeIf { !it.report }
    Column(Modifier.fillMaxSize().background(Fc.Background).systemBarsPadding().testTag("help_screen")) {
        TopBar("Help", onBack = onClose, backTag = "help_close")
        PageList {
            item { Muted("Tap a question to see the answer.") }
            if (doc == null || doc.items.isEmpty()) {
                item { EmptyState("The questions could not be opened", body = "You can still write to us.", icon = R.drawable.ic_help) }
            }
            itemsIndexed(doc?.items.orEmpty()) { i, q ->
                val expanded = open == i
                val turn by animateFloatAsState(if (expanded) 180f else 0f, label = "chevron")
                FcCard(
                    Modifier
                        .animateContentSize()
                        .semantics { stateDescription = if (expanded) "Open" else "Closed" }
                        .testTag("help_question"),
                    onClick = { open = if (expanded) -1 else i },
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(q.question, style = MaterialTheme.typography.titleSmall, color = Fc.Text, modifier = Modifier.weight(1f))
                        Spacer(Modifier.width(Gap.Small))
                        Icon(
                            painterResource(R.drawable.ic_chevron_down),
                            contentDescription = null,
                            tint = Fc.Muted,
                            modifier = Modifier.size(20.dp).rotate(turn),
                        )
                    }
                    if (expanded) {
                        Spacer(Modifier.height(Gap.Small))
                        Text(q.answer, style = MaterialTheme.typography.bodyMedium, color = Fc.Text, modifier = Modifier.testTag("help_answer"))
                    }
                }
            }
            item { ConnectionCheckCard(vm, showStart = true) }
            item {
                FcCard(Modifier.testTag("help_contact")) {
                    Text("Still need help?", style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.semantics { heading() })
                    Spacer(Modifier.height(Gap.Small))
                    when {
                        t?.number != null -> {
                            Banner("Thanks! Your ticket number is ${t.number}.", Fc.Success, Modifier.testTag("ticket_number"))
                            Spacer(Modifier.height(Gap.Small))
                            Muted("We read every report. If you write to us, add this number.", small = true)
                        }
                        canReport && writing -> {
                            OutlinedTextField(
                                value = text,
                                onValueChange = { if (it.length <= 4000) text = it },
                                label = { Text("What went wrong?") },
                                minLines = 4,
                                shape = Corners.Control,
                                colors = fieldColors(),
                                modifier = Modifier.fillMaxWidth().testTag("problem_text"),
                            )
                            if (vm.hasAppNotes) {
                                Row(
                                    Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                        .toggleable(value = addNotes, role = Role.Checkbox, onValueChange = { addNotes = it })
                                        .testTag("problem_add_notes"),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Checkbox(checked = addNotes, onCheckedChange = null, colors = CheckboxDefaults.colors(checkedColor = Fc.AccentEmphasis, uncheckedColor = Fc.Muted))
                                    Spacer(Modifier.width(Gap.Small))
                                    Text("Add the app's notes (they help us find the problem)", style = MaterialTheme.typography.bodyMedium, color = Fc.Text)
                                }
                            }
                            t?.error?.let { Banner(it, Fc.Danger, Modifier.testTag("ticket_error")) }
                            Spacer(Modifier.height(Gap.Small))
                            PrimaryButton(
                                if (vm.ticket.sending) "Sending..." else "Send",
                                onClick = { vm.reportProblem(text, addNotes) },
                                enabled = text.trim().length >= 3,
                                busy = vm.ticket.sending,
                                modifier = Modifier.fillMaxWidth().testTag("problem_send"),
                            )
                        }
                        canReport -> SecondaryButton(
                            "Report a problem",
                            onClick = {
                                vm.clearTicket()
                                writing = true
                            },
                            icon = R.drawable.ic_flag,
                            modifier = Modifier.fillMaxWidth().testTag("report_problem"),
                        )
                    }
                    Spacer(Modifier.height(Gap.Small))
                    SecondaryButton(
                        "Email us",
                        onClick = { emailUs(context, vm.supportEmail, t?.number) },
                        icon = R.drawable.ic_mail,
                        modifier = Modifier.fillMaxWidth().testTag("email_us"),
                    )
                    Spacer(Modifier.height(Gap.Tiny))
                    Muted(vm.supportEmail, Modifier.fillMaxWidth(), small = true, textAlign = TextAlign.Center)
                }
            }
        }
    }
}

private fun emailUs(context: Context, address: String, ticket: String?, body: String? = null) {
    val subject = listOfNotNull("FastCompute help", ticket, "V${BuildConfig.VERSION_NAME}").joinToString(" ")
    val intent = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:")).apply {
        putExtra(Intent.EXTRA_EMAIL, arrayOf(address))
        putExtra(Intent.EXTRA_SUBJECT, subject)
        if (body != null) putExtra(Intent.EXTRA_TEXT, body)
    }
    try {
        context.startActivity(intent)
    } catch (e: ActivityNotFoundException) {
        openCustomTab(context, "mailto:$address?subject=" + Uri.encode(subject) + (body?.let { "&body=" + Uri.encode(it) } ?: ""))
    }
}

/**
 * "Check my connection": tests the internet, the hub's address, the hub, Google sign-in and the sign-in helper on
 * this phone, one by one, and shows each with a green or red dot and simple words. [showStart]: the card has its own
 * "Check my connection" button (Help); on the sign-in screen a link starts it instead.
 */
@Composable
fun ConnectionCheckCard(vm: AppViewModel, showStart: Boolean, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val c = vm.connectionCheck
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(2_500)
            copied = false
        }
    }
    FcCard(modifier.testTag("connection_card")) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconTile(R.drawable.ic_wifi, Fc.AccentText, size = 36.dp)
            Spacer(Modifier.width(Gap.Medium))
            Column(Modifier.weight(1f)) {
                Text("Check my connection", style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.semantics { heading() })
                Muted("Finds out which part does not work.", small = true)
            }
        }
        when {
            c.running -> {
                Spacer(Modifier.height(Gap.Medium))
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }.testTag("connection_running"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CircularProgressIndicator(Modifier.size(20.dp), color = Fc.Accent, strokeWidth = 2.dp)
                    Spacer(Modifier.width(Gap.Medium))
                    Text("Checking...", style = MaterialTheme.typography.bodyLarge, color = Fc.Text)
                }
            }
            c.steps.isNotEmpty() -> {
                Spacer(Modifier.height(Gap.Small))
                c.steps.forEachIndexed { i, step -> ConnectionStepRow(i, step) }
                Spacer(Modifier.height(Gap.Small))
                Banner(
                    if (c.allOk) "Everything works." else "Something does not work. The red lines say what to try.",
                    if (c.allOk) Fc.Success else Fc.Danger,
                    Modifier.testTag("connection_result"),
                )
                c.at?.let {
                    Spacer(Modifier.height(Gap.Tiny))
                    Muted("Checked at ${Format.time(it)}", small = true)
                }
                Spacer(Modifier.height(Gap.Medium))
                // One under the other, so the words fit on small phones and with big text.
                Column(verticalArrangement = Arrangement.spacedBy(Gap.Small)) {
                    SecondaryButton("Check again", onClick = { vm.checkConnection() }, icon = R.drawable.ic_refresh, modifier = Modifier.fillMaxWidth().testTag("check_again"))
                    SecondaryButton(
                        if (copied) "Copied" else "Copy",
                        onClick = {
                            copyText(context, ConnectionCheck.summary(c.steps))
                            copied = true
                        },
                        icon = if (copied) R.drawable.ic_check else R.drawable.ic_copy,
                        modifier = Modifier.fillMaxWidth().testTag("connection_copy"),
                    )
                    if (!c.allOk) {
                        SecondaryButton(
                            "Email us",
                            onClick = {
                                emailUs(context, vm.supportEmail, null, "My connection check:\n" + ConnectionCheck.summary(c.steps) + "\n\nWhat I was doing:\n")
                            },
                            icon = R.drawable.ic_mail,
                            modifier = Modifier.fillMaxWidth().testTag("connection_email"),
                        )
                    }
                }
            }
            showStart -> {
                Spacer(Modifier.height(Gap.Medium))
                SecondaryButton("Check my connection", onClick = { vm.checkConnection() }, icon = R.drawable.ic_wifi, modifier = Modifier.fillMaxWidth().testTag("check_connection"))
            }
        }
    }
}

/** One check: a green or red dot, its name in bold and what it found, in simple words. */
@Composable
private fun ConnectionStepRow(index: Int, step: ConnectionCheck.Step) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 6.dp)
            .semantics(mergeDescendants = true) {}
            .testTag("connection_step_$index"),
        verticalAlignment = Alignment.Top,
    ) {
        Box(Modifier.padding(top = 6.dp)) { Dot(if (step.ok) Fc.Success else Fc.Danger, 10.dp, if (step.ok) "Works" else "Does not work") }
        Spacer(Modifier.width(Gap.Medium))
        Column(Modifier.weight(1f)) {
            Text(step.name, style = MaterialTheme.typography.titleSmall, color = Fc.Text)
            Text(step.detail, style = MaterialTheme.typography.bodyMedium, color = if (step.ok) Fc.Muted else Fc.Text)
        }
    }
}

/** Puts [text] on the clipboard (to paste into an e-mail). */
private fun copyText(context: Context, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText("FastCompute connection check", text))
}

@Composable
private fun fieldColors() = OutlinedTextFieldDefaults.colors(
    focusedTextColor = Fc.Text,
    unfocusedTextColor = Fc.Text,
    focusedBorderColor = Fc.Accent,
    unfocusedBorderColor = Fc.Border,
    focusedLabelColor = Fc.AccentText,
    unfocusedLabelColor = Fc.Muted,
    cursorColor = Fc.Accent,
    focusedContainerColor = Fc.Background,
    unfocusedContainerColor = Fc.Background,
)

/** The reasons people can pick when they report a user (hub: p_reason). */
private val REPORT_REASONS = listOf(
    "illegal" to "Illegal stuff",
    "deepfake" to "Harmful AI deepfakes",
    "mining" to "Crypto-mining",
    "rude" to "Rude or harmful",
    "other" to "Something else",
)

/** "Report" on one of my rentals: why, a few optional words, then the ticket number. */
@Composable
fun ReportUserDialog(vm: AppViewModel, rentalId: String, onClose: () -> Unit) {
    var reason by rememberSaveable { mutableStateOf<String?>(null) }
    var text by rememberSaveable { mutableStateOf("") }
    val t = vm.ticket.takeIf { it.report }
    AlertDialog(
        modifier = DialogTags,
        onDismissRequest = { if (!vm.ticket.sending) onClose() },
        containerColor = Fc.Raised,
        titleContentColor = Fc.Text,
        textContentColor = Fc.Text,
        shape = Corners.Dialog,
        icon = {
            Icon(
                painterResource(if (t?.number != null) R.drawable.ic_check else R.drawable.ic_flag),
                contentDescription = null,
                tint = if (t?.number != null) Fc.Success else Fc.Danger,
            )
        },
        title = { Text(if (t?.number != null) "Thanks for telling us" else "Report this person", textAlign = TextAlign.Center, modifier = Modifier.testTag("report_title")) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (t?.number != null) {
                    Text("Your ticket number is ${t.number}.", style = MaterialTheme.typography.bodyLarge, color = Fc.Success, modifier = Modifier.testTag("report_ticket"))
                    Spacer(Modifier.height(6.dp))
                    Text("We never tell them who reported them.", style = MaterialTheme.typography.bodyMedium)
                } else {
                    Muted("What is wrong?")
                    Column(Modifier.selectableGroup()) {
                        REPORT_REASONS.forEach { (wire, label) ->
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                    .clip(Corners.Control)
                                    .selectable(selected = reason == wire, role = Role.RadioButton, onClick = { reason = wire })
                                    .testTag("report_reason_$wire"),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                RadioButton(selected = reason == wire, onClick = null, colors = RadioButtonDefaults.colors(selectedColor = Fc.Accent, unselectedColor = Fc.Muted))
                                Spacer(Modifier.width(Gap.Small))
                                Text(label, style = MaterialTheme.typography.bodyMedium)
                            }
                        }
                    }
                    Spacer(Modifier.height(Gap.Tiny))
                    OutlinedTextField(
                        value = text,
                        onValueChange = { if (it.length <= 4000) text = it },
                        label = { Text("More words (you can skip this)") },
                        minLines = 2,
                        shape = Corners.Control,
                        colors = fieldColors(),
                        modifier = Modifier.fillMaxWidth().testTag("report_text"),
                    )
                    Spacer(Modifier.height(6.dp))
                    Muted("We never tell them who reported them.", small = true)
                    t?.error?.let {
                        Spacer(Modifier.height(6.dp))
                        Banner(it, Fc.Danger, Modifier.testTag("ticket_error"))
                    }
                }
            }
        },
        confirmButton = {
            if (t?.number != null) {
                TextButton(onClick = onClose, modifier = Modifier.heightIn(min = 48.dp).testTag("report_done")) {
                    Text("OK", color = Fc.AccentText, style = MaterialTheme.typography.labelLarge)
                }
            } else {
                TextButton(
                    onClick = { reason?.let { vm.reportUser(rentalId, it, text) } },
                    enabled = reason != null && !vm.ticket.sending,
                    modifier = Modifier.heightIn(min = 48.dp).testTag("report_send"),
                ) {
                    Text(
                        if (vm.ticket.sending) "Sending..." else "Send report",
                        color = if (reason != null) Fc.DangerText else Fc.Muted,
                        style = MaterialTheme.typography.labelLarge,
                    )
                }
            }
        },
        dismissButton = {
            if (t?.number == null) {
                TextButton(onClick = onClose, enabled = !vm.ticket.sending, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text("Cancel", color = Fc.Text, style = MaterialTheme.typography.labelLarge)
                }
            }
        },
    )
}

/** Shown in Me when a checked update waits: "FastCompute V0.0.1.5 is ready". */
@Composable
fun UpdateRow(m: UpdateManifest, onOpen: () -> Unit) {
    FcCard(Modifier.testTag("update_row"), onClick = onOpen, border = Fc.Accent.copy(alpha = 0.6f), wash = Fc.Accent) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconTile(R.drawable.ic_download, Fc.AccentText, size = 36.dp)
            Spacer(Modifier.width(Gap.Medium))
            Column(Modifier.weight(1f)) {
                Text("FastCompute V${m.androidVersion} is ready", style = MaterialTheme.typography.titleSmall, color = Fc.Text)
                Muted("Tap to install the update.", small = true)
            }
            Icon(painterResource(R.drawable.ic_chevron_right), contentDescription = null, tint = Fc.Muted, modifier = Modifier.size(20.dp))
        }
    }
}
