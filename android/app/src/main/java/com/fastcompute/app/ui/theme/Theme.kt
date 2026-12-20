package com.fastcompute.app.ui.theme

import android.content.ContentResolver
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * GitHub Primer dark colors. Depth comes from these steps, not from shadows:
 * Background (the page) < Surface (cards, bars) < Raised < Control (buttons, chosen rows) < Border.
 * Every text color here was measured against the backgrounds it is used on (WCAG AA, 4.5:1 or more),
 * including the soft colour washes and tints below.
 */
object Fc {
    val Background = Color(0xFF0D1117)
    val Surface = Color(0xFF161B22)
    /** A step above Surface: the bottom bar and other things that sit on top of the page. */
    val Raised = Color(0xFF1C2128)
    val Control = Color(0xFF21262D)
    val Border = Color(0xFF30363D)
    /** The top edge of cards and buttons, a little lighter, as if lit from above. */
    val BorderLit = Color(0xFF3D444D)
    val Text = Color(0xFFE6EDF3)
    /** Primer's newer muted grey: 5.9:1 on Surface, 4.9:1 or more on every 12% tint over it (the older #8B949E was 4.6:1). */
    val Muted = Color(0xFF9198A1)
    val Accent = Color(0xFF2F81F7)
    /** Accent-colored words: 5.2:1 or more on every background here (Accent itself is only 4.0:1 on tinted ones). */
    val AccentText = Color(0xFF58A6FF)
    /** Filled buttons, tabs and pictures with white text on them (white on Accent is only 3.7:1; this is 4.6:1). */
    val AccentEmphasis = Color(0xFF1F6FEB)
    /** The darker bottom of blue buttons (white on it: 6.0:1), so they look gently rounded, not flat. */
    val AccentDeep = Color(0xFF1A5BD0)
    val Success = Color(0xFF3FB950)
    /** Green buttons with white text (white on Success is only 2.5:1; this is 4.6:1). */
    val SuccessEmphasis = Color(0xFF238636)
    /** The darker bottom of green buttons (white on it: 5.9:1). */
    val SuccessDeep = Color(0xFF1C702D)
    val Warning = Color(0xFFD29922)
    /** Orange, for a serious warning (Primer "severe"; 5.7:1 on its own 12% tint, 6.8:1 on Surface). */
    val Severe = Color(0xFFF0883E)
    val Danger = Color(0xFFF85149)
    /** Red words on grey buttons and red chips: 6.0:1 or more (Danger itself is only 4.5:1 there). */
    val DangerText = Color(0xFFFF7B72)

    /** The colour to write words in for [color]: the lighter text shade for blue and red, else the colour itself. */
    fun textOn(color: Color): Color = when (color) {
        Accent -> AccentText
        Danger -> DangerText
        else -> color
    }

    /** A soft background in [color] for chips and notes (12%: every text color on it stays at 4.5:1 or more). */
    fun tint(color: Color): Color = color.copy(alpha = 0.12f)

    /** The fill of a strong button in [color]: its own colour at the top, a slightly darker shade at the bottom. */
    fun fill(color: Color): Brush = Brush.verticalGradient(listOf(color, deep(color)))

    private fun deep(color: Color): Color = when (color) {
        AccentEmphasis -> AccentDeep
        SuccessEmphasis -> SuccessDeep
        else -> color
    }

    /** The edge of cards and grey buttons: lighter along the top (lit from above), the normal border lower down. */
    val LitEdge: Brush = Brush.verticalGradient(listOf(BorderLit, Border))

    /** A faint light rim along the top of a strong button; it fades out before the words. */
    val Sheen: Brush = Brush.verticalGradient(0f to Color.White.copy(alpha = 0.24f), 0.5f to Color.Transparent)

    /**
     * The soft wash on the main card of a screen (credits, Bonus hours, the profile): [color] at 10% in the top-left
     * corner, fading out towards the bottom right. It is never stronger than a tint, so text on it keeps 4.5:1 or more.
     */
    fun wash(color: Color, width: Float, height: Float): Brush = Brush.linearGradient(
        listOf(color.copy(alpha = 0.1f), color.copy(alpha = 0.03f), Color.Transparent),
        start = Offset.Zero,
        end = Offset(width, height),
    )
}

/** One spacing scale (4 dp steps), used by every screen. */
object Gap {
    val Tiny = 4.dp
    val Small = 8.dp
    val Medium = 12.dp
    val Normal = 16.dp
    val Large = 24.dp
    val Huge = 32.dp
}

/** One shape scale: small controls, buttons and fields, cards, dialogs and sheets. Soft, friendly corners. */
object Corners {
    val Small = RoundedCornerShape(6.dp)
    val Control = RoundedCornerShape(12.dp)
    val Card = RoundedCornerShape(16.dp)
    val Dialog = RoundedCornerShape(20.dp)
    val Pill = RoundedCornerShape(50)
}

/**
 * One set of timings for everything that moves: quick and calm, never bouncy. Nothing moves when the phone's
 * "Remove animations" setting is on ([LocalReduceMotion]); Compose also scales every duration by that setting.
 */
object Motion {
    /** A press, a colour change. */
    const val QUICK = 120
    /** Most things: a tab, a choice, a bar filling up. */
    const val NORMAL = 240
    /** A page sliding in. */
    const val PAGE = 320
    /** Starts fast, ends gently (Material "emphasized decelerate"). */
    val Ease = CubicBezierEasing(0.05f, 0.7f, 0.1f, 1f)
}

/** True while the phone's "Remove animations" setting (Accessibility, or Developer options) is on. */
val LocalReduceMotion = compositionLocalOf { false }

private fun animationsOff(resolver: ContentResolver): Boolean =
    Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f

/** Reads "Remove animations" and follows it when it changes while the app is open. */
@Composable
private fun rememberAnimationsOff(): Boolean {
    val resolver = LocalContext.current.contentResolver
    var off by remember { mutableStateOf(animationsOff(resolver)) }
    DisposableEffect(resolver) {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                off = animationsOff(resolver)
            }
        }
        resolver.registerContentObserver(Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE), false, observer)
        onDispose { resolver.unregisterContentObserver(observer) }
    }
    return off
}

/** Content never gets wider than this on tablets and phones turned sideways (it is centered instead). */
val MaxContentWidth = 640.dp

private val colors = darkColorScheme(
    primary = Fc.Accent,
    onPrimary = Color.White,
    primaryContainer = Fc.AccentEmphasis,
    onPrimaryContainer = Color.White,
    secondary = Fc.Success,
    onSecondary = Color.White,
    tertiary = Fc.Warning,
    onTertiary = Color.Black,
    background = Fc.Background,
    onBackground = Fc.Text,
    surface = Fc.Surface,
    onSurface = Fc.Text,
    surfaceVariant = Fc.Surface,
    onSurfaceVariant = Fc.Muted,
    surfaceTint = Fc.Background,
    surfaceBright = Fc.Control,
    surfaceDim = Fc.Background,
    surfaceContainerLowest = Fc.Background,
    surfaceContainerLow = Fc.Surface,
    surfaceContainer = Fc.Surface,
    surfaceContainerHigh = Fc.Raised,
    surfaceContainerHighest = Fc.Control,
    inverseSurface = Fc.Text,
    inverseOnSurface = Fc.Background,
    outline = Fc.Border,
    outlineVariant = Fc.Border,
    error = Fc.Danger,
    onError = Color.White,
)

private val shapes = Shapes(
    extraSmall = Corners.Small,
    small = RoundedCornerShape(10.dp),
    medium = Corners.Card,
    large = Corners.Dialog,
    extraLarge = Corners.Dialog,
)

private val base = Typography()

/**
 * The type scale: screen titles (headlineSmall, bold), card titles (titleMedium), rows (titleSmall), reading text
 * (bodyLarge / bodyMedium), small print (bodySmall) and buttons (labelLarge). No extra letter spacing, like GitHub.
 */
private val typography = Typography(
    headlineLarge = base.headlineLarge.copy(fontWeight = FontWeight.Bold, fontSize = 30.sp, lineHeight = 36.sp, letterSpacing = 0.sp),
    headlineMedium = base.headlineMedium.copy(fontWeight = FontWeight.SemiBold, fontSize = 26.sp, lineHeight = 32.sp, letterSpacing = 0.sp),
    headlineSmall = base.headlineSmall.copy(fontWeight = FontWeight.Bold, fontSize = 26.sp, lineHeight = 32.sp, letterSpacing = 0.sp),
    titleLarge = base.titleLarge.copy(fontWeight = FontWeight.SemiBold, fontSize = 20.sp, lineHeight = 26.sp, letterSpacing = 0.sp),
    titleMedium = base.titleMedium.copy(fontWeight = FontWeight.SemiBold, fontSize = 17.sp, lineHeight = 23.sp, letterSpacing = 0.sp),
    titleSmall = base.titleSmall.copy(fontWeight = FontWeight.SemiBold, fontSize = 15.sp, lineHeight = 21.sp, letterSpacing = 0.sp),
    bodyLarge = base.bodyLarge.copy(fontSize = 16.sp, lineHeight = 23.sp, letterSpacing = 0.sp),
    bodyMedium = base.bodyMedium.copy(fontSize = 15.sp, lineHeight = 21.sp, letterSpacing = 0.sp),
    bodySmall = base.bodySmall.copy(fontSize = 13.sp, lineHeight = 18.sp, letterSpacing = 0.sp),
    labelLarge = base.labelLarge.copy(fontWeight = FontWeight.SemiBold, fontSize = 16.sp, lineHeight = 20.sp, letterSpacing = 0.sp),
    labelMedium = base.labelMedium.copy(fontWeight = FontWeight.Medium, fontSize = 13.sp, lineHeight = 16.sp, letterSpacing = 0.sp),
    labelSmall = base.labelSmall.copy(fontWeight = FontWeight.Medium, fontSize = 12.sp, lineHeight = 16.sp, letterSpacing = 0.sp),
)

/** Big numbers (balances). Same-width digits, so a changing number does not jump around. */
val BigNumber = TextStyle(
    fontSize = 40.sp,
    fontWeight = FontWeight.Bold,
    color = Fc.Text,
    lineHeight = 46.sp,
    letterSpacing = 0.sp,
    fontFeatureSettings = "tnum",
)

/** Numbers in rows and chips (amounts, countdowns): same-width digits. */
val Digits = TextStyle(fontFeatureSettings = "tnum")

@Composable
fun FastComputeTheme(content: @Composable () -> Unit) {
    CompositionLocalProvider(LocalReduceMotion provides rememberAnimationsOff()) {
        MaterialTheme(colorScheme = colors, typography = typography, shapes = shapes, content = content)
    }
}
