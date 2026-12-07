package com.fastcompute.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.fastcompute.app.R
import com.fastcompute.app.data.Library
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap

/** Me > "Open-source licenses": every library in the app, grouped by license, with the license text. */
@Composable
fun LicensesScreen(onClose: () -> Unit) {
    BackHandler(onBack = onClose)
    val context = LocalContext.current
    val libraries = remember { Library.load(context) }
    val open = libraries.orEmpty().filter { it.openSource }.groupBy { it.licenseName }.toSortedMap(compareBy({ it != Library.APACHE_2 }, { it }))
    val google = libraries.orEmpty().filter { !it.openSource }
    var shown by rememberSaveable { mutableStateOf("") }

    Column(Modifier.fillMaxSize().background(Fc.Background).systemBarsPadding().testTag("licenses_screen")) {
        TopBar("Open-source licenses", onBack = onClose, backTag = "licenses_close")
        PageList(Modifier.testTag("licenses_list")) {
            item { Muted("FastCompute is built with these open-source programs. Thank you!", Modifier.testTag("licenses_thanks")) }
            if (libraries == null) {
                item { Banner("The list could not be opened. Please update the app.", Fc.Warning) }
            }
            open.forEach { (license, libs) ->
                item(key = "group-$license") {
                    FcCard(Modifier.testTag("license_group")) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            IconTile(R.drawable.ic_code, Fc.AccentText, size = 36.dp)
                            Spacer(Modifier.width(Gap.Medium))
                            Column(Modifier.weight(1f)) {
                                Text(license, style = MaterialTheme.typography.titleMedium, color = Fc.Text, modifier = Modifier.testTag("license_name"))
                                Muted(if (libs.size == 1) "1 program" else "${libs.size} programs", small = true)
                            }
                        }
                        Spacer(Modifier.height(Gap.Small))
                        HorizontalDivider(color = Fc.Border)
                        Spacer(Modifier.height(Gap.Tiny))
                        libs.forEach { LibraryRow(it) }
                        val text = remember(license) { libs.firstNotNullOfOrNull { Library.licenseText(context, it) } }
                        Spacer(Modifier.height(Gap.Small))
                        if (text != null) {
                            SecondaryButton(
                                if (shown == license) "Hide the license text" else "Read the license text",
                                onClick = { shown = if (shown == license) "" else license },
                                icon = R.drawable.ic_document,
                                modifier = Modifier.fillMaxWidth().testTag("license_toggle"),
                            )
                            if (shown == license) {
                                Spacer(Modifier.height(Gap.Small))
                                SelectionContainer {
                                    Text(
                                        text.trim(),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = Fc.Text,
                                        modifier = Modifier.background(Fc.Background).padding(Gap.Medium).testTag("license_text"),
                                    )
                                }
                            }
                        } else {
                            libs.firstNotNullOfOrNull { it.licenseUrl }?.let { url ->
                                SecondaryButton("Read the license", onClick = { openCustomTab(context, url) }, icon = R.drawable.ic_document, modifier = Modifier.fillMaxWidth())
                            }
                        }
                    }
                }
            }
            if (google.isNotEmpty()) {
                item(key = "google") {
                    FcCard(Modifier.testTag("google_terms_group")) {
                        Text("Google programs (not open source)", style = MaterialTheme.typography.titleMedium, color = Fc.Text)
                        Muted("Ads and Google Play services come with Google's own terms.", small = true)
                        Spacer(Modifier.height(Gap.Small))
                        HorizontalDivider(color = Fc.Border)
                        Spacer(Modifier.height(Gap.Tiny))
                        google.forEach { LibraryRow(it) }
                        Spacer(Modifier.height(Gap.Small))
                        google.firstNotNullOfOrNull { it.licenseUrl }?.let { url ->
                            SecondaryButton("Read Google's terms", onClick = { openCustomTab(context, url) }, icon = R.drawable.ic_document, modifier = Modifier.fillMaxWidth().testTag("google_terms_link"))
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun LibraryRow(lib: Library) {
    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag("library_row")) {
        Text(
            lib.title,
            style = MaterialTheme.typography.bodyMedium,
            color = Fc.Text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.testTag("library_name"),
        )
        Text(
            listOfNotNull(lib.coordinates, lib.version).joinToString(" \u00B7 "),
            style = MaterialTheme.typography.bodySmall,
            color = Fc.Muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
