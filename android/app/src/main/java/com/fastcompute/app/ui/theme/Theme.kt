package com.fastcompute.app.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * GitHub Primer dark colors. Depth comes from these steps, not from shadows:
 * Background (the page) < Surface (cards, bars) < Control (buttons, chosen rows) < Border.
 * Every text color here was measured against the backgrounds it is used on (WCAG AA, 4.5:1 or more).
 */
object Fc {
    val Background = Color(0xFF0D1117)
    val Surface = Color(0xFF161B22)
    val Control = Color(0xFF21262D)
    val Border = Color(0xFF30363D)
    val Text = Color(0xFFE6EDF3)
    val Muted = Color(0xFF8B949E)
    val Accent = Color(0xFF2F81F7)
    /** Accent-colored words: 5.2:1 or more on every background here (Accent itself is only 4.0:1 on tinted ones). */
    val AccentText = Color(0xFF58A6FF)
    /** Filled buttons, tabs and pictures with white text on them (white on Accent is only 3.7:1; this is 4.6:1). */
    val AccentEmphasis = Color(0xFF1F6FEB)
    val Success = Color(0xFF3FB950)
    /** Green buttons with white text (white on Success is only 2.5:1; this is 4.6:1). */
    val SuccessEmphasis = Color(0xFF238636)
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

/** One shape scale: small controls, buttons and fields, cards, dialogs and sheets. */
object Corners {
    val Small = RoundedCornerShape(6.dp)
    val Control = RoundedCornerShape(10.dp)
    val Card = RoundedCornerShape(12.dp)
    val Dialog = RoundedCornerShape(16.dp)
    val Pill = RoundedCornerShape(50)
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
    surfaceContainerHigh = Fc.Surface,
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
    small = RoundedCornerShape(8.dp),
    medium = Corners.Card,
    large = Corners.Dialog,
    extraLarge = Corners.Dialog,
)

private val base = Typography()

/**
 * The type scale: screen titles (headlineSmall), card titles (titleMedium), rows (titleSmall), reading text
 * (bodyLarge / bodyMedium), small print (bodySmall) and buttons (labelLarge). No extra letter spacing, like GitHub.
 */
private val typography = Typography(
    headlineLarge = base.headlineLarge.copy(fontWeight = FontWeight.SemiBold, fontSize = 30.sp, lineHeight = 36.sp, letterSpacing = 0.sp),
    headlineMedium = base.headlineMedium.copy(fontWeight = FontWeight.SemiBold, fontSize = 26.sp, lineHeight = 32.sp, letterSpacing = 0.sp),
    headlineSmall = base.headlineSmall.copy(fontWeight = FontWeight.SemiBold, fontSize = 24.sp, lineHeight = 30.sp, letterSpacing = 0.sp),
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
    fontWeight = FontWeight.SemiBold,
    color = Fc.Text,
    lineHeight = 46.sp,
    letterSpacing = 0.sp,
    fontFeatureSettings = "tnum",
)

/** Numbers in rows and chips (amounts, countdowns): same-width digits. */
val Digits = TextStyle(fontFeatureSettings = "tnum")

@Composable
fun FastComputeTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = colors, typography = typography, shapes = shapes, content = content)
}
