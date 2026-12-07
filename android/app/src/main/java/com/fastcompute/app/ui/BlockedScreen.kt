package com.fastcompute.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.fastcompute.app.R
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap

/**
 * The hub refuses this Google account or this internet connection. Shows the hub's exact words, and the way out:
 * "Try again" for a blocked connection (those bans end), "Sign out" when signed in, otherwise "OK".
 * Nothing asks the hub again while this is on screen.
 */
@Composable
fun BlockedScreen(notice: BlockNotice, onTryAgain: () -> Unit, onClose: () -> Unit, onSignOut: () -> Unit) {
    // Back does nothing here: the notice stays until a button is used.
    BackHandler {}
    MessagePage(
        icon = R.drawable.ic_blocked,
        color = Fc.Danger,
        title = if (notice.connection) "FastCompute is blocked on this connection" else "This account can't use FastCompute",
        titleTag = "blocked_title",
        modifier = Modifier.testTag("blocked_screen"),
    ) {
        // The hub's own words (people may want to copy the support e-mail address).
        SelectionContainer {
            Text(notice.text, style = MaterialTheme.typography.bodyLarge, color = Fc.Text, modifier = Modifier.testTag("blocked_text"))
        }
        Spacer(Modifier.height(Gap.Large))
        Column(verticalArrangement = Arrangement.spacedBy(Gap.Small)) {
            if (notice.connection) {
                PrimaryButton("Try again", onClick = onTryAgain, icon = R.drawable.ic_refresh, modifier = Modifier.fillMaxWidth().testTag("blocked_try_again"))
            }
            if (notice.canSignOut) {
                SecondaryButton("Sign out", onClick = onSignOut, contentColor = Fc.Danger, icon = R.drawable.ic_logout, modifier = Modifier.fillMaxWidth().testTag("blocked_sign_out"))
            }
            if (!notice.connection && !notice.canSignOut) {
                PrimaryButton("OK", onClick = onClose, modifier = Modifier.fillMaxWidth().testTag("blocked_ok"))
            }
        }
    }
}
