package com.fastcompute.app.ui

import android.provider.Settings
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import com.fastcompute.app.ui.theme.Fc

/** One quarter of the logo: where it is (left/top as parts of the size), where it flies in from, and its turn. */
private class LogoPiece(val left: Float, val top: Float, val dx: Float, val dy: Float, val turn: Float)

private val PIECES = listOf(
    LogoPiece(0f, 0f, -0.45f, -0.4f, -14f),
    LogoPiece(0.5f, 0f, 0.45f, -0.4f, 12f),
    LogoPiece(0f, 0.5f, -0.45f, 0.4f, 10f),
    LogoPiece(0.5f, 0.5f, 0.45f, 0.4f, -12f),
)

/**
 * The logo comes together: its four quarters fly in, then a soft blue glow, like the PC app's loading screen and
 * Home. Afterwards it is the plain logo. With the phone's "Remove animations" setting it simply shows.
 */
@Composable
fun LogoComesTogether(painter: Painter, contentDescription: String, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val still = remember {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }
    val come = remember { Animatable(if (still) 1f else 0f) }
    val glow = remember { Animatable(if (still) 0.15f else 0f) }
    LaunchedEffect(still) {
        if (still) return@LaunchedEffect
        come.animateTo(1f, tween(durationMillis = 900, easing = FastOutSlowInEasing))
        glow.animateTo(0.5f, tween(durationMillis = 450))
        glow.animateTo(0.15f, tween(durationMillis = 900))
    }
    Box(
        modifier
            .semantics(mergeDescendants = true) { this.contentDescription = contentDescription }
            .drawBehind {
                // A soft round glow behind the logo (it fades out before its edge, so no hard line shows).
                val a = glow.value
                if (a > 0f) {
                    val r = size.height * 1.1f
                    drawCircle(Brush.radialGradient(listOf(Fc.Accent.copy(alpha = a), Color.Transparent), center = center, radius = r), r, center)
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        val p = come.value
        // The whole logo gives the size (like before); it shows once the pieces are in place.
        Image(painter, null, contentScale = ContentScale.Fit, modifier = Modifier.alpha(if (p >= 1f) 1f else 0f))
        if (p < 1f) {
            PIECES.forEachIndexed { i, piece ->
                val t = ((p - i * 0.08f) / 0.76f).coerceIn(0f, 1f) // one after the other
                val left = 1f - t
                Image(
                    painter,
                    null,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .matchParentSize()
                        .alpha((t * 1.8f).coerceAtMost(1f))
                        .drawWithContent {
                            val w = size.width
                            val h = size.height
                            withTransform({
                                translate(piece.dx * w * left, piece.dy * h * left)
                                rotate(piece.turn * left, Offset(w / 2f, h / 2f))
                                clipRect(piece.left * w, piece.top * h, (piece.left + 0.5f) * w, (piece.top + 0.5f) * h)
                            }) { this@drawWithContent.drawContent() }
                        },
                )
            }
        }
    }
}
