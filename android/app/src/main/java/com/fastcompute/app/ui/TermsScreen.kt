package com.fastcompute.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import com.fastcompute.app.data.AgeGroup
import com.fastcompute.app.data.Format
import com.fastcompute.app.data.TermsDoc
import com.fastcompute.app.ui.theme.Corners
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap
import com.fastcompute.app.ui.theme.MaxContentWidth
import com.fastcompute.app.ui.theme.Motion

private const val DOT = " \u00B7 "

/** BeforeSignIn: before Google opens. Blocking: signed in, but not agreed to this version yet. Read: from Me. */
enum class TermsMode { BeforeSignIn, Blocking, Read }

/**
 * Who is agreeing, like the PC app's age choices (app/ui/js/legal.js). "I am under 13" can't agree: FastCompute is for
 * people who are 13 or older, and the hub only knows the two other answers ([group] is null).
 */
private enum class AgeChoice(val text: String, val tag: String, val group: AgeGroup?) {
    Adult("I am 18 or older. I agree to the Terms and the Privacy Notice.", "terms_adult", AgeGroup.Adult),
    Teen("I am 13 to 17. My parent or guardian read this with me and agrees for me.", "terms_minor", AgeGroup.MinorWithParent),
    Under13("I am under 13.", "terms_under13", null),
}

private const val UNDER_13 = "Sorry, FastCompute is only for people who are 13 or older. You can't make an account yet."

/**
 * "Terms and Privacy": the full text (scrolls), then who agrees (three choices, none picked at first) and the
 * buttons. The choices and buttons stay on screen while the text scrolls; on a small screen with big text the choices
 * get at most 40% of the height and scroll themselves, so the Terms text always keeps some room.
 */
@Composable
fun TermsScreen(
    doc: TermsDoc?,
    mode: TermsMode,
    onCancel: () -> Unit,
    onAgree: (AgeGroup) -> Unit = {},
    busy: Boolean = false,
    error: String? = null,
    agreedAt: Long? = null,
) {
    var choice by rememberSaveable { mutableStateOf<AgeChoice?>(null) }
    val choicesScroll = rememberScrollState()
    // The note under "I am under 13" (or an error from the hub) shows at once, even where the choices scroll.
    LaunchedEffect(choice == AgeChoice.Under13, error) {
        if (choice == AgeChoice.Under13 || error != null) {
            withFrameNanos { }
            choicesScroll.animateScrollTo(choicesScroll.maxValue)
        }
    }
    if (mode != TermsMode.Blocking) BackHandler(onBack = onCancel)
    BoxWithConstraints(
        Modifier
            .fillMaxSize()
            .background(Fc.Background)
            .systemBarsPadding()
            .testTag("terms_screen"),
    ) {
        val choicesMax = maxHeight * 0.4f
        Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
            Column(Modifier.widthIn(max = MaxContentWidth + Gap.Huge).fillMaxWidth().weight(1f)) {
                Column(Modifier.fillMaxWidth().padding(start = Gap.Normal, end = Gap.Normal, top = Gap.Normal, bottom = Gap.Medium)) {
                    Text(
                        "Terms and Privacy",
                        style = MaterialTheme.typography.headlineSmall,
                        color = Fc.Text,
                        modifier = Modifier.semantics { heading() }.testTag("terms_title"),
                    )
                    val line = listOfNotNull(
                        doc?.version?.let { "Version $it" },
                        agreedAt?.let { "You agreed " + Format.dayAndTime(it, System.currentTimeMillis()) },
                    ).joinToString(DOT)
                    if (line.isNotEmpty()) {
                        Spacer(Modifier.height(2.dp))
                        Muted(line, Modifier.testTag("terms_version"), small = true)
                    }
                    when (mode) {
                        TermsMode.BeforeSignIn -> {
                            Spacer(Modifier.height(Gap.Small))
                            Muted("Please read this before you sign in.")
                        }
                        TermsMode.Blocking -> {
                            Spacer(Modifier.height(Gap.Medium))
                            Banner("Please read this and agree to keep using FastCompute.", Fc.Accent, Modifier.testTag("terms_needed"))
                        }
                        TermsMode.Read -> Unit
                    }
                }
                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(horizontal = Gap.Normal)
                        .clip(Corners.Card)
                        .background(Fc.Surface)
                        .border(1.dp, Fc.LitEdge, Corners.Card)
                        .testTag("terms_text"),
                    contentPadding = PaddingValues(Gap.Normal),
                ) {
                    if (doc == null) {
                        item { Muted("The Terms could not be opened. Please update the app.") }
                    } else {
                        doc.title?.let { title ->
                            item { Text(title, style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.padding(bottom = Gap.Tiny)) }
                        }
                        items(doc.blocks) { TermsBlock(it) }
                    }
                }
            }
            // The choices and buttons: always on screen, on their own panel.
            HorizontalDivider(color = Fc.Border, modifier = Modifier.padding(top = Gap.Medium))
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(Fc.Surface),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Column(Modifier.widthIn(max = MaxContentWidth + Gap.Huge).fillMaxWidth().padding(Gap.Normal)) {
                    if (mode == TermsMode.Read) {
                        SecondaryButton("Close", onClick = onCancel, modifier = Modifier.fillMaxWidth().testTag("terms_close"))
                    } else {
                        Column(Modifier.heightIn(max = choicesMax).verticalScroll(choicesScroll)) {
                            Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(Gap.Small)) {
                                AgeChoice.entries.forEach { c ->
                                    Choice(c.text, choice == c, c.tag) { choice = c }
                                }
                            }
                            if (choice == AgeChoice.Under13) {
                                Spacer(Modifier.height(Gap.Small))
                                Banner(UNDER_13, Fc.Warning, Modifier.testTag("terms_under13_note"))
                            }
                            if (error != null) {
                                Spacer(Modifier.height(Gap.Small))
                                Banner(error, Fc.Danger, Modifier.testTag("terms_error"))
                            }
                        }
                        Spacer(Modifier.height(Gap.Medium))
                        // Only 18+ or 13 to 17 can agree ("I am under 13" keeps it off).
                        val group = choice?.group
                        TermsButtons(
                            cancel = if (mode == TermsMode.Blocking) "Sign out" else "Cancel",
                            agree = if (mode == TermsMode.Blocking) "Agree" else "Agree and continue",
                            onCancel = onCancel,
                            onAgree = { group?.let(onAgree) },
                            canAgree = group != null && doc?.version != null,
                            busy = busy,
                        )
                    }
                }
            }
        }
    }
}

/**
 * "Cancel" (or "Sign out") and "Agree" side by side, or one under the other ("Agree" first) when their words would not
 * fit next to each other (a small phone with big text), so a button's words are never cut off.
 */
@Composable
private fun TermsButtons(cancel: String, agree: String, onCancel: () -> Unit, onAgree: () -> Unit, canAgree: Boolean, busy: Boolean) {
    val measurer = rememberTextMeasurer()
    val style = MaterialTheme.typography.labelLarge
    val density = LocalDensity.current
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        // The words plus the button's padding on both sides (and a few dp to spare).
        fun need(text: String) = with(density) { measurer.measure(text, style).size.width.toDp() } + 40.dp
        val room = maxWidth - Gap.Small
        val sideBySide = need(cancel) <= room * (1f / 2.9f) && need(agree) <= room * (1.9f / 2.9f)
        val cancelButton = @Composable { m: Modifier ->
            SecondaryButton(cancel, onClick = onCancel, enabled = !busy, modifier = m.testTag("terms_cancel"))
        }
        val agreeButton = @Composable { m: Modifier ->
            PrimaryButton(if (busy) "Saving..." else agree, onClick = onAgree, enabled = canAgree, busy = busy, modifier = m.testTag("terms_agree"))
        }
        if (sideBySide) {
            Row(horizontalArrangement = Arrangement.spacedBy(Gap.Small)) {
                cancelButton(Modifier.weight(1f))
                agreeButton(Modifier.weight(1.9f))
            }
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(Gap.Small)) {
                agreeButton(Modifier.fillMaxWidth())
                cancelButton(Modifier.fillMaxWidth())
            }
        }
    }
}

/** One of the three "who agrees" choices: a card with a round button; the chosen one gets a blue border. */
@Composable
private fun Choice(text: String, selected: Boolean, tag: String, onSelect: () -> Unit) {
    // The chosen card turns blue smoothly (at once with "Remove animations").
    val fill by animateColorAsState(if (selected) Fc.tint(Fc.Accent) else Fc.Background, tween(Motion.NORMAL), label = "choice fill")
    val edge by animateColorAsState(if (selected) Fc.Accent else Fc.Border, tween(Motion.NORMAL), label = "choice edge")
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clip(Corners.Control)
            .background(fill)
            .border(1.dp, edge, Corners.Control)
            .selectable(selected = selected, onClick = onSelect, role = Role.RadioButton)
            .padding(end = Gap.Medium, top = Gap.Tiny, bottom = Gap.Tiny)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(
            selected = selected,
            onClick = null,
            modifier = Modifier.padding(horizontal = Gap.Medium),
            colors = RadioButtonDefaults.colors(selectedColor = Fc.AccentText, unselectedColor = Fc.Muted),
        )
        Text(text, style = MaterialTheme.typography.bodyMedium, color = Fc.Text)
    }
}

@Composable
private fun TermsBlock(block: TermsDoc.Block) {
    when (block) {
        is TermsDoc.Heading -> Text(
            block.text,
            style = MaterialTheme.typography.titleSmall,
            color = Fc.Text,
            modifier = Modifier.padding(top = Gap.Normal, bottom = Gap.Tiny).semantics { heading() },
        )
        is TermsDoc.SubHeading -> Text(
            block.text,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
            color = Fc.Text,
            modifier = Modifier.padding(top = Gap.Small, bottom = 2.dp),
        )
        is TermsDoc.Paragraph -> if (block.text.startsWith("Version ")) {
            Muted(block.text, Modifier.padding(bottom = Gap.Small), small = true)
        } else {
            Text(block.text, style = MaterialTheme.typography.bodyMedium, color = Fc.Text, modifier = Modifier.padding(vertical = Gap.Tiny))
        }
        is TermsDoc.Bullet -> Row(Modifier.padding(start = Gap.Tiny, top = 3.dp, bottom = 3.dp)) {
            Text("\u2022", style = MaterialTheme.typography.bodyMedium, color = Fc.Muted)
            Spacer(Modifier.width(10.dp))
            Text(leadInBold(block.text), style = MaterialTheme.typography.bodyMedium, color = Fc.Text)
        }
    }
}

/** "Hosts: Users who..." -> "Hosts:" in bold, so each point is easy to find. */
private fun leadInBold(text: String): AnnotatedString {
    val cut = text.indexOf(": ")
    if (cut !in 1..48) return AnnotatedString(text)
    return buildAnnotatedString {
        withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(text.substring(0, cut + 1)) }
        append(text.substring(cut + 1))
    }
}
