package com.fastcompute.app.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Log
import android.util.LruCache
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.fastcompute.app.BuildConfig
import com.fastcompute.app.R
import com.fastcompute.app.auth.SignInException
import com.fastcompute.app.data.Format
import com.fastcompute.app.data.Http
import com.fastcompute.app.data.HubStatus
import com.fastcompute.app.data.Kinds
import com.fastcompute.app.ui.theme.BigNumber
import com.fastcompute.app.ui.theme.Corners
import com.fastcompute.app.ui.theme.Digits
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap
import com.fastcompute.app.ui.theme.MaxContentWidth
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException

/** How the hub connection is doing, for the light in every screen title (null: no answer yet). */
val LocalHubStatus = staticCompositionLocalOf<HubStatus?> { null }

/** A dialog is its own window: this makes the test tags inside it visible to automated tests (as resource ids) too. */
@OptIn(ExperimentalComposeUiApi::class)
val DialogTags: Modifier = Modifier.semantics { testTagsAsResourceId = true }

/** The widest a screen's top bar gets: the content width plus its 16 dp sides, so titles line up with the cards. */
private val BarMaxWidth = MaxContentWidth + Gap.Huge

/** A small chip with a dot and a word ("Working", "Offline", "Updating"): the word says it, the colour only helps. */
@Composable
fun StatusLight(status: HubStatus, modifier: Modifier = Modifier) {
    val (color, word) = when (status) {
        HubStatus.Working -> Fc.Success to "Working"
        HubStatus.Offline -> Fc.Danger to "Offline"
        HubStatus.Updating -> Fc.Warning to "Updating"
    }
    Row(
        modifier
            .clip(Corners.Pill)
            .background(Fc.tint(color))
            .semantics(mergeDescendants = true) { contentDescription = "Connection: $word" }
            .testTag("status_light")
            .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Dot(color, 8.dp)
        Spacer(Modifier.width(6.dp))
        Text(word, style = MaterialTheme.typography.labelMedium, color = color, maxLines = 1, modifier = Modifier.testTag("status_word"))
    }
}

/** Debug builds: logs text that is cut off with "..." (the small-screen check in scripts/android-e2e.js reads it). */
fun logIfCut(text: String): (TextLayoutResult) -> Unit = { result ->
    if (BuildConfig.DEBUG && result.hasVisualOverflow) Log.d("FastComputeLayout", "cut off: $text")
}

/**
 * A card: Surface, a 1 dp border, 12 dp corners, 16 dp inside. With [onClick] the whole card is one button
 * (it shows a press effect and TalkBack reads it as one item).
 */
@Composable
fun FcCard(
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    border: Color = Fc.Border,
    background: Color = Fc.Surface,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(Corners.Card)
            .background(background)
            .border(1.dp, border, Corners.Card)
            .then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier)
            .padding(Gap.Normal),
        content = content,
    )
}

/** A small label on a soft background in its colour ("Trust 12", "Running", "You"). */
@Composable
fun Pill(text: String, color: Color = Fc.Muted, modifier: Modifier = Modifier) {
    Text(
        text = text,
        color = Fc.textOn(color),
        style = MaterialTheme.typography.labelMedium.merge(Digits),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        onTextLayout = logIfCut(text),
        modifier = modifier
            .clip(Corners.Pill)
            .background(Fc.tint(color))
            .padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

/** A small coloured dot. [description] says what it means for TalkBack ("Online"); without one it is only decoration. */
@Composable
fun Dot(color: Color, size: Dp = 10.dp, description: String? = null) {
    Box(
        Modifier
            .size(size)
            .clip(CircleShape)
            .background(color)
            .then(if (description != null) Modifier.semantics { contentDescription = description } else Modifier),
    )
}

/** A picture in a soft square (what kind of thing a row is about: a PC, a GPU, storage...). */
@Composable
fun IconTile(icon: Int, color: Color = Fc.AccentText, size: Dp = 40.dp) {
    Box(Modifier.size(size).clip(Corners.Control).background(Fc.tint(color)), contentAlignment = Alignment.Center) {
        Icon(painterResource(icon), contentDescription = null, tint = color, modifier = Modifier.size(size * 0.55f))
    }
}

/** The picture for a kind of offer or rental. */
fun kindIcon(kind: String?): Int = when (kind) {
    Kinds.GPU -> R.drawable.ic_gpu
    Kinds.STORAGE -> R.drawable.ic_storage
    else -> R.drawable.ic_computer
}

/** A section title in a list ("Sharing now"): TalkBack can jump between these. */
@Composable
fun SectionTitle(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        style = MaterialTheme.typography.titleMedium,
        color = Fc.Text,
        modifier = modifier
            .padding(top = Gap.Small)
            .semantics { heading() },
    )
}

@Composable
fun Muted(text: String, modifier: Modifier = Modifier, small: Boolean = false, textAlign: TextAlign? = null) {
    Text(
        text,
        color = Fc.Muted,
        style = if (small) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
        textAlign = textAlign,
        modifier = modifier,
    )
}

/** A note on a soft background with a picture: blue = information, amber = please look, red = something went wrong. */
@Composable
fun Banner(text: String, color: Color = Fc.Warning, modifier: Modifier = Modifier) {
    val icon = when (color) {
        Fc.Accent, Fc.AccentText, Fc.AccentEmphasis -> R.drawable.ic_info
        Fc.Success -> R.drawable.ic_check
        else -> R.drawable.ic_warning
    }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(Corners.Control)
            .background(Fc.tint(color))
            .border(1.dp, color.copy(alpha = 0.4f), Corners.Control)
            .semantics { liveRegion = LiveRegionMode.Polite }
            .padding(horizontal = Gap.Medium, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(icon), contentDescription = null, tint = Fc.textOn(color), modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(10.dp))
        Text(text, color = Fc.Text, style = MaterialTheme.typography.bodyMedium)
    }
}

/**
 * The main button of a screen or card (white words on a strong colour). [busy]: it is working on it (a small
 * spinner, and it can't be pressed again). Disabled: grey.
 */
@Composable
fun PrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    icon: Int? = null,
    color: Color = Fc.AccentEmphasis,
    busy: Boolean = false,
) {
    Button(
        onClick = onClick,
        enabled = enabled && !busy,
        modifier = modifier.heightIn(min = 48.dp),
        shape = Corners.Control,
        contentPadding = PaddingValues(horizontal = Gap.Normal, vertical = 10.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = color,
            contentColor = Color.White,
            disabledContainerColor = if (busy) color else Fc.Control,
            disabledContentColor = if (busy) Color.White else Fc.Muted,
        ),
    ) {
        ButtonInside(text, icon, busy, Color.White)
    }
}

/** Any other button: a quiet grey button with a thin border. [contentColor] for words like "Sign out" in red. */
@Composable
fun SecondaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    contentColor: Color = Fc.Text,
    icon: Int? = null,
    busy: Boolean = false,
) {
    val words = Fc.textOn(contentColor)
    OutlinedButton(
        onClick = onClick,
        enabled = enabled && !busy,
        modifier = modifier.heightIn(min = 48.dp),
        shape = Corners.Control,
        border = BorderStroke(1.dp, Fc.Border),
        contentPadding = PaddingValues(horizontal = Gap.Medium, vertical = Gap.Small),
        colors = ButtonDefaults.outlinedButtonColors(
            containerColor = Fc.Control,
            contentColor = words,
            disabledContainerColor = Fc.Control,
            disabledContentColor = if (busy) words else Fc.Muted,
        ),
    ) {
        ButtonInside(text, icon, busy, words)
    }
}

/** A button that is only words (and maybe a picture), for small extra actions like "Report" or "Remove". */
@Composable
fun QuietButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    color: Color = Fc.Muted,
    icon: Int? = null,
) {
    TextButton(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.heightIn(min = 48.dp),
        shape = Corners.Control,
        contentPadding = PaddingValues(horizontal = Gap.Medium, vertical = Gap.Small),
    ) {
        val shown = if (enabled) Fc.textOn(color) else Fc.Muted.copy(alpha = 0.6f)
        if (icon != null) {
            Icon(painterResource(icon), contentDescription = null, tint = shown, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(6.dp))
        }
        Text(text, color = shown, style = MaterialTheme.typography.labelLarge, maxLines = 1, onTextLayout = logIfCut(text))
    }
}

@Composable
private fun ButtonInside(text: String, icon: Int?, busy: Boolean, spinnerColor: Color) {
    if (busy) {
        CircularProgressIndicator(Modifier.size(18.dp), color = spinnerColor, strokeWidth = 2.dp)
        Spacer(Modifier.width(10.dp))
    } else if (icon != null) {
        Icon(painterResource(icon), contentDescription = null, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(Gap.Small))
    }
    Text(text, style = MaterialTheme.typography.labelLarge, maxLines = 1, overflow = TextOverflow.Ellipsis, onTextLayout = logIfCut(text))
}

/** A filled bar that shows how far along something is (0..1). It only shows progress; you can't drag it. */
@Composable
fun ProgressBar(fraction: Float, color: Color = Fc.Accent, modifier: Modifier = Modifier, description: String? = null) {
    val value = fraction.coerceIn(0f, 1f)
    Box(
        modifier
            .fillMaxWidth()
            .height(8.dp)
            .clip(Corners.Pill)
            .background(Fc.Control)
            .semantics {
                progressBarRangeInfo = ProgressBarRangeInfo(value, 0f..1f)
                if (description != null) contentDescription = description
            },
    ) {
        Box(
            Modifier
                .fillMaxHeight()
                .fillMaxWidth(value)
                .clip(Corners.Pill)
                .background(color),
        )
    }
}

/** A row of choices inside a screen, like small tabs. Big enough to tap easily. */
@Composable
fun <T> SegmentedControl(
    options: List<T>,
    selected: T,
    label: (T) -> String,
    tag: (T) -> String,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier
            .fillMaxWidth()
            .clip(Corners.Card)
            .background(Fc.Surface)
            .border(1.dp, Fc.Border, Corners.Card)
            .padding(4.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        options.forEach { option ->
            val on = option == selected
            Box(
                Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp)
                    .clip(RoundedCorner9)
                    .background(if (on) Fc.AccentEmphasis else Color.Transparent)
                    .clickable { onSelect(option) }
                    .semantics {
                        role = Role.Tab
                        this.selected = on
                    }
                    .testTag(tag(option))
                    .padding(horizontal = 6.dp, vertical = 10.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    label(option),
                    color = if (on) Color.White else Fc.Muted,
                    style = MaterialTheme.typography.labelLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    onTextLayout = logIfCut(label(option)),
                )
            }
        }
    }
}

private val RoundedCorner9 = androidx.compose.foundation.shape.RoundedCornerShape(9.dp)

/**
 * The top bar of a main screen: the title, the hub status chip ("Working" / "Offline" / "Updating") with when it was
 * last updated, and a refresh button. It stays put while the list scrolls under it.
 * Long-press on the title opens the Developer screen (debug builds).
 */
@Composable
fun ScreenHeader(
    title: String,
    subtitle: String?,
    onRefresh: (() -> Unit)?,
    refreshing: Boolean,
    onLongPressTitle: (() -> Unit)?,
) {
    val status = LocalHubStatus.current
    Column(Modifier.fillMaxWidth().background(Fc.Background)) {
        Row(
            Modifier
                .align(Alignment.CenterHorizontally)
                .widthIn(max = BarMaxWidth)
                .fillMaxWidth()
                .padding(start = Gap.Normal, end = Gap.Tiny, top = Gap.Medium, bottom = Gap.Medium),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    title,
                    style = MaterialTheme.typography.headlineSmall,
                    color = Fc.Text,
                    maxLines = 1,
                    modifier = Modifier.semantics { heading() }.testTag("screen_title").longPress(onLongPressTitle),
                )
                if (status != null || subtitle != null) {
                    Spacer(Modifier.height(6.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (status != null) StatusLight(status)
                        if (status != null && subtitle != null) Spacer(Modifier.width(Gap.Small))
                        if (subtitle != null) {
                            Text(
                                subtitle,
                                style = MaterialTheme.typography.bodySmall,
                                color = Fc.Muted,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                onTextLayout = logIfCut(subtitle),
                                modifier = Modifier.weight(1f, fill = false),
                            )
                        }
                    }
                }
            }
            if (onRefresh != null) RefreshButton(refreshing, onRefresh)
        }
        if (status == HubStatus.Updating) {
            Banner(
                "FastCompute is being updated. Some things may not work for a few minutes.",
                Fc.Warning,
                Modifier
                    .align(Alignment.CenterHorizontally)
                    .widthIn(max = BarMaxWidth)
                    .padding(start = Gap.Normal, end = Gap.Normal, bottom = Gap.Medium)
                    .testTag("status_updating"),
            )
        }
        HorizontalDivider(color = Fc.Border)
    }
}

@Composable
private fun RefreshButton(refreshing: Boolean, onRefresh: () -> Unit) {
    if (refreshing) {
        Box(Modifier.size(48.dp).semantics { contentDescription = "Refreshing" }, contentAlignment = Alignment.Center) {
            CircularProgressIndicator(Modifier.size(20.dp), color = Fc.Muted, strokeWidth = 2.dp)
        }
    } else {
        IconButton(onClick = onRefresh) {
            Icon(painterResource(R.drawable.ic_refresh), contentDescription = "Refresh", tint = Fc.Text)
        }
    }
}

/** The top bar of a page opened from another one (Help, Licenses...): Back, then the title. */
@Composable
fun TopBar(title: String, onBack: () -> Unit, backTag: String, modifier: Modifier = Modifier) {
    Column(modifier.fillMaxWidth().background(Fc.Background)) {
        Row(
            Modifier
                .align(Alignment.CenterHorizontally)
                .widthIn(max = BarMaxWidth)
                .fillMaxWidth()
                .heightIn(min = 64.dp)
                .padding(start = Gap.Tiny, end = Gap.Normal),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack, modifier = Modifier.testTag(backTag)) {
                Icon(painterResource(R.drawable.ic_back), contentDescription = "Back", tint = Fc.Text)
            }
            Spacer(Modifier.width(Gap.Tiny))
            Text(
                title,
                style = MaterialTheme.typography.titleLarge,
                color = Fc.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                onTextLayout = logIfCut(title),
                modifier = Modifier.weight(1f).semantics { heading() },
            )
        }
        HorizontalDivider(color = Fc.Border)
    }
}

/** A scrolling list: 16 dp at the sides on phones; centered and at most [MaxContentWidth] wide on bigger screens. */
@Composable
fun PageList(
    modifier: Modifier = Modifier,
    state: LazyListState = rememberLazyListState(),
    content: LazyListScope.() -> Unit,
) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val side = ((maxWidth - MaxContentWidth) / 2).coerceAtLeast(Gap.Normal)
        LazyColumn(
            modifier = modifier.fillMaxSize(),
            state = state,
            contentPadding = PaddingValues(start = side, end = side, top = Gap.Normal, bottom = Gap.Large),
            verticalArrangement = Arrangement.spacedBy(Gap.Medium),
            content = content,
        )
    }
}

/** Like [PageList], for a page that is one long column. */
@Composable
fun PageColumn(
    modifier: Modifier = Modifier,
    verticalArrangement: Arrangement.Vertical = Arrangement.spacedBy(Gap.Medium),
    horizontalAlignment: Alignment.Horizontal = Alignment.Start,
    content: @Composable ColumnScope.() -> Unit,
) {
    Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), contentAlignment = Alignment.TopCenter) {
        Column(
            modifier
                .widthIn(max = BarMaxWidth)
                .fillMaxWidth()
                .padding(start = Gap.Normal, end = Gap.Normal, top = Gap.Normal, bottom = Gap.Large),
            verticalArrangement = verticalArrangement,
            horizontalAlignment = horizontalAlignment,
            content = content,
        )
    }
}

/** "Nothing here yet": a picture, a short title and one line that says what to do (dashed border, like GitHub). */
@Composable
fun EmptyState(title: String, modifier: Modifier = Modifier, body: String? = null, icon: Int = R.drawable.ic_inbox) {
    Column(
        modifier
            .fillMaxWidth()
            .drawBehind {
                val stroke = 1.dp.toPx()
                drawRoundRect(
                    color = Fc.Border,
                    topLeft = Offset(stroke / 2, stroke / 2),
                    size = Size(size.width - stroke, size.height - stroke),
                    cornerRadius = CornerRadius(12.dp.toPx()),
                    style = Stroke(width = stroke, pathEffect = PathEffect.dashPathEffect(floatArrayOf(6.dp.toPx(), 4.dp.toPx()))),
                )
            }
            .semantics(mergeDescendants = true) {}
            .padding(horizontal = Gap.Large, vertical = Gap.Large),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(Modifier.size(48.dp).clip(CircleShape).background(Fc.Control), contentAlignment = Alignment.Center) {
            Icon(painterResource(icon), contentDescription = null, tint = Fc.Muted, modifier = Modifier.size(24.dp))
        }
        Spacer(Modifier.height(Gap.Medium))
        Text(title, style = MaterialTheme.typography.titleSmall, color = Fc.Text, textAlign = TextAlign.Center)
        if (body != null) {
            Spacer(Modifier.height(Gap.Tiny))
            Text(body, style = MaterialTheme.typography.bodyMedium, color = Fc.Muted, textAlign = TextAlign.Center)
        }
    }
}

/** Grey cards that gently pulse while the real ones load (TalkBack says "Loading"). */
@Composable
fun LoadingCards(modifier: Modifier = Modifier, count: Int = 2) {
    val transition = rememberInfiniteTransition(label = "loading")
    val pulse = transition.animateFloat(0.45f, 0.9f, infiniteRepeatable(tween(800), RepeatMode.Reverse), label = "pulse")
    Column(
        modifier
            .fillMaxWidth()
            .semantics(mergeDescendants = true) { contentDescription = "Loading" }
            .testTag("loading"),
        verticalArrangement = Arrangement.spacedBy(Gap.Medium),
    ) {
        repeat(count) {
            FcCard {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Bone(Modifier.size(40.dp), pulse, Corners.Control)
                    Spacer(Modifier.width(Gap.Medium))
                    Column(Modifier.weight(1f)) {
                        Bone(Modifier.fillMaxWidth(0.5f).height(14.dp), pulse)
                        Spacer(Modifier.height(10.dp))
                        Bone(Modifier.fillMaxWidth(0.85f).height(12.dp), pulse)
                    }
                }
            }
        }
    }
}

/** One grey shape of a loading card; [pulse] is read while drawing only, so the screen does not recompose. */
@Composable
private fun Bone(modifier: Modifier, pulse: State<Float>, shape: Shape = Corners.Small) {
    Box(modifier.graphicsLayer { alpha = pulse.value }.clip(shape).background(Fc.Control))
}

/** Rows that open a page, together in one card with lines between them (like a settings list). */
@Composable
fun NavGroup(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier
            .fillMaxWidth()
            .clip(Corners.Card)
            .background(Fc.Surface)
            .border(1.dp, Fc.Border, Corners.Card),
        content = content,
    )
}

/** One row of a [NavGroup]: a picture, a title, a short line under it, and an arrow. The whole row is one button. */
@Composable
fun NavRow(title: String, subtitle: String?, icon: Int, tag: String, onClick: () -> Unit, first: Boolean = false, iconColor: Color = Fc.Muted) {
    if (!first) HorizontalDivider(color = Fc.Border, modifier = Modifier.padding(start = 56.dp))
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 60.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = Gap.Normal, vertical = 10.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(icon), contentDescription = null, tint = iconColor, modifier = Modifier.size(22.dp))
        Spacer(Modifier.width(18.dp))
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleSmall, color = Fc.Text)
            if (subtitle != null) Text(subtitle, style = MaterialTheme.typography.bodySmall, color = Fc.Muted)
        }
        Spacer(Modifier.width(Gap.Small))
        Icon(painterResource(R.drawable.ic_chevron_right), contentDescription = null, tint = Fc.Muted, modifier = Modifier.size(20.dp))
    }
}

/** A number with a small label over it, on a darker tile ("Credits 250.00"). [valueTag] tags the number only. */
@Composable
fun StatTile(label: String, value: String, modifier: Modifier = Modifier, valueTag: String? = null, icon: Int? = null) {
    Column(
        modifier
            .clip(Corners.Control)
            .background(Fc.Background)
            .semantics(mergeDescendants = true) {}
            .padding(horizontal = Gap.Medium, vertical = 10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (icon != null) {
                Icon(painterResource(icon), contentDescription = null, tint = Fc.Muted, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
            }
            // Big text on a small phone: the label may take two lines rather than be cut.
            Text(label, style = MaterialTheme.typography.bodySmall, color = Fc.Muted, maxLines = 2)
        }
        Spacer(Modifier.height(2.dp))
        // Long numbers get a little smaller instead of being cut off.
        BasicText(
            value,
            style = MaterialTheme.typography.titleLarge.merge(Digits).copy(color = Fc.Text),
            maxLines = 1,
            autoSize = TextAutoSize.StepBased(minFontSize = 13.sp, maxFontSize = MaterialTheme.typography.titleLarge.fontSize, stepSize = 1.sp),
            modifier = if (valueTag != null) Modifier.testTag(valueTag) else Modifier,
        )
    }
}

/** A balance: a big number with its unit next to it ("250.00 credits"). Long numbers shrink to fit. */
@Composable
fun BigAmount(value: String, unit: String, valueTag: String, modifier: Modifier = Modifier) {
    Row(modifier.fillMaxWidth()) {
        BasicText(
            value,
            style = BigNumber,
            maxLines = 1,
            autoSize = TextAutoSize.StepBased(minFontSize = 22.sp, maxFontSize = 40.sp, stepSize = 2.sp),
            modifier = Modifier.weight(1f, fill = false).alignByBaseline().testTag(valueTag),
        )
        Spacer(Modifier.width(Gap.Small))
        Text(unit, style = MaterialTheme.typography.titleMedium, color = Fc.Muted, maxLines = 1, modifier = Modifier.alignByBaseline())
    }
}

@Composable
fun Modifier.longPress(action: (() -> Unit)?): Modifier {
    if (action == null) return this
    val current by rememberUpdatedState(action)
    return this.pointerInput(Unit) { detectTapGestures(onLongPress = { current() }) }
}

@Composable
fun Avatar(url: String?, name: String?, size: Dp = 56.dp) {
    val bitmap by produceState<Bitmap?>(initialValue = null, url) {
        value = if (url == null) null else Avatars.load(url)
    }
    val image = bitmap
    if (image != null) {
        Image(
            bitmap = image.asImageBitmap(),
            contentDescription = "Profile picture",
            contentScale = ContentScale.Crop,
            modifier = Modifier.size(size).clip(CircleShape).border(1.dp, Fc.Border, CircleShape),
        )
    } else {
        Box(Modifier.size(size).clip(CircleShape).background(Fc.AccentEmphasis), contentAlignment = Alignment.Center) {
            Text(initials(name), color = Color.White, style = MaterialTheme.typography.titleMedium)
        }
    }
}

private fun initials(name: String?): String {
    val words = name?.trim()?.split(Regex("\\s+"))?.filter { it.isNotEmpty() }.orEmpty()
    return words.take(2).joinToString("") { it.first().uppercase() }.ifEmpty { "?" }
}

/** Profile pictures, downloaded once per app run (HTTPS only, at most 2 MB). */
object Avatars {
    private val cache = LruCache<String, Bitmap>(8)

    suspend fun load(url: String): Bitmap? = withContext(Dispatchers.IO) {
        cache.get(url)?.let { return@withContext it }
        // Google picture URLs end in =s96-c; ask for a sharper one, like the desktop app.
        val sharper = url.replace(Regex("=s\\d+(-c)?$"), "=s192-c")
        val bitmap = try {
            val bytes = try {
                Http.getImage(sharper, 2_000_000)
            } catch (e: IOException) {
                if (sharper == url) throw e else Http.getImage(url, 2_000_000)
            }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: throw IOException("not a picture")
        } catch (e: Exception) {
            if (BuildConfig.DEBUG) Log.d("FastCompute", "profile picture not loaded: ${e.javaClass.simpleName}: ${e.message}")
            return@withContext null
        }
        cache.put(url, bitmap)
        bitmap
    }
}

fun updatedText(updatedAt: Long?): String? = updatedAt?.let { "Updated " + Format.time(it) }

/** Opens Google sign-in in a Chrome Custom Tab (Google does not allow sign-in inside an app's own web view). */
fun openCustomTab(context: Context, url: String) {
    val colors = CustomTabColorSchemeParams.Builder()
        .setToolbarColor(0xFF161B22.toInt())
        .setNavigationBarColor(0xFF0D1117.toInt())
        .build()
    val intent = CustomTabsIntent.Builder()
        .setColorScheme(CustomTabsIntent.COLOR_SCHEME_DARK)
        .setColorSchemeParams(CustomTabsIntent.COLOR_SCHEME_DARK, colors)
        .setDefaultColorSchemeParams(colors)
        .setShowTitle(true)
        .build()
    try {
        intent.launchUrl(context, Uri.parse(url))
    } catch (e: ActivityNotFoundException) {
        throw SignInException("No web browser was found on this phone.")
    }
}
