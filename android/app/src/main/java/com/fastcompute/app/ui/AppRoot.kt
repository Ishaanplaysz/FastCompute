package com.fastcompute.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedContentTransitionScope
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.fastcompute.app.R
import com.fastcompute.app.data.Account
import com.fastcompute.app.ui.theme.Corners
import com.fastcompute.app.ui.theme.Fc
import com.fastcompute.app.ui.theme.Gap
import com.fastcompute.app.ui.theme.LocalReduceMotion
import com.fastcompute.app.ui.theme.Motion
import kotlinx.coroutines.delay

enum class Tab(val label: String, val icon: Int) {
    Market("Market", R.drawable.ic_market),
    History("History", R.drawable.ic_history),
    Wallet("Wallet", R.drawable.ic_wallet),
    Me("Me", R.drawable.ic_person),
}

/** What fills the screen. [depth] 1 or more: a page opened from another one (it slides in from the side, and back). */
private enum class Page(val depth: Int) {
    Developer(2), OutOfSupportHelp(1), OutOfSupport(0), Blocked(0), TermsFirst(0), SignIn(0), TermsNeeded(0),
    TermsRead(1), Licenses(1), Help(1), Main(0),
}

/** The page on screen; a blocked notice goes with its page, so the page can still show it while it fades out. */
private data class Shown(val page: Page, val block: BlockNotice?)

/**
 * Pages move like Material's "shared axis": a page opened from another one comes in from the right (30 dp) as the
 * old one fades, and goes back the same way; other changes simply fade. The new page is always on top, and the old
 * one ignores taps while it fades ([leaving]). Nothing moves with "Remove animations".
 */
private fun AnimatedContentTransitionScope<Shown>.pageTransition(shift: Int, still: Boolean): ContentTransform {
    if (still) return EnterTransition.None togetherWith ExitTransition.None
    val from = initialState.page.depth
    val to = targetState.page.depth
    val move = tween<androidx.compose.ui.unit.IntOffset>(Motion.PAGE, easing = Motion.Ease)
    val fadeInLater = fadeIn(tween(Motion.NORMAL, delayMillis = 80))
    val fadeOutSoon = fadeOut(tween(Motion.QUICK))
    return when {
        to > from -> (slideInHorizontally(move) { shift } + fadeInLater) togetherWith (slideOutHorizontally(move) { -shift } + fadeOutSoon)
        to < from -> (slideInHorizontally(move) { -shift } + fadeInLater) togetherWith (slideOutHorizontally(move) { shift } + fadeOutSoon)
        else -> fadeInLater togetherWith fadeOutSoon
    }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun AppRoot(vm: AppViewModel) {
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(Unit) { vm.messages.collect { snackbar.showSnackbar(it) } }
    var showDeveloper by rememberSaveable { mutableStateOf(false) }
    var readingTerms by rememberSaveable { mutableStateOf(false) }
    var readingLicenses by rememberSaveable { mutableStateOf(false) }
    var readingHelp by rememberSaveable { mutableStateOf(false) }
    var tab by rememberSaveable { mutableStateOf(Tab.Market) }
    val openDeveloper: (() -> Unit)? = if (vm.canUseLocalHub) ({ showDeveloper = true }) else null
    val context = LocalContext.current
    val blocked = vm.blocked
    val outOfSupport = vm.outOfSupport != null
    val termsShown = vm.termsBeforeSignIn || (vm.signedIn && (vm.termsNeeded || readingTerms || readingLicenses || readingHelp)) ||
        blocked != null || outOfSupport
    val page = when {
        showDeveloper -> Page.Developer
        // This app version is out of support: "Please update FastCompute" (Update now, Help) and nothing else.
        outOfSupport && readingHelp -> Page.OutOfSupportHelp
        outOfSupport -> Page.OutOfSupport
        // The hub refuses this account or this internet connection: its words, and the way out.
        blocked != null -> Page.Blocked
        // Before Google opens (first sign-in and "Add another account"): read and agree first.
        vm.termsBeforeSignIn -> Page.TermsFirst
        !vm.signedIn -> Page.SignIn
        // Signed in, but not agreed to these Terms yet (or they changed): agree, or sign out.
        vm.termsNeeded -> Page.TermsNeeded
        readingTerms -> Page.TermsRead
        readingLicenses -> Page.Licenses
        readingHelp -> Page.Help
        else -> Page.Main
    }
    val still = LocalReduceMotion.current
    val shift = with(LocalDensity.current) { 30.dp.roundToPx() }

    Box(
        Modifier
            .fillMaxSize()
            .background(Fc.Background)
            .semantics { testTagsAsResourceId = true },
    ) {
        AnimatedContent(
            targetState = Shown(page, if (page == Page.Blocked) blocked else null),
            contentKey = { it.page },
            transitionSpec = { pageTransition(shift, still) },
            label = "page",
            modifier = Modifier.fillMaxSize(),
        ) { shown ->
            Box(Modifier.fillMaxSize().leaving(shown.page != page)) {
                when (shown.page) {
                    Page.Developer -> {
                        BackHandler { showDeveloper = false }
                        DeveloperScreen(vm, onClose = { showDeveloper = false })
                    }
                    Page.OutOfSupportHelp -> HelpScreen(vm, canReport = false, onClose = { readingHelp = false })
                    Page.OutOfSupport -> OutOfSupportScreen(vm, onHelp = { readingHelp = true }, onLongPressTitle = openDeveloper)
                    Page.Blocked -> shown.block?.let { notice ->
                        BlockedScreen(notice, onTryAgain = { vm.closeBlocked(tryAgain = true) }, onClose = { vm.closeBlocked(tryAgain = false) }, onSignOut = { vm.signOut() })
                    }
                    Page.TermsFirst -> TermsScreen(
                        vm.terms,
                        TermsMode.BeforeSignIn,
                        onCancel = { vm.cancelTermsBeforeGoogle() },
                        onAgree = { age -> vm.agreeAndSignInWithGoogle(age) { url -> openCustomTab(context, url) } },
                    )
                    Page.SignIn -> SignInScreen(vm, openDeveloper)
                    Page.TermsNeeded -> TermsScreen(
                        vm.terms,
                        TermsMode.Blocking,
                        onCancel = { vm.signOut() },
                        onAgree = { vm.acceptTerms(it) },
                        busy = vm.acceptingTerms || vm.actions.signingOut,
                        error = vm.termsError,
                    )
                    Page.TermsRead -> TermsScreen(
                        vm.terms,
                        TermsMode.Read,
                        onCancel = { readingTerms = false },
                        agreedAt = vm.account.profile?.termsAcceptedAt,
                    )
                    Page.Licenses -> LicensesScreen(onClose = { readingLicenses = false })
                    Page.Help -> HelpScreen(vm, canReport = true, onClose = {
                        readingHelp = false
                        vm.clearTicket()
                    })
                    Page.Main -> MainScreen(
                        vm, tab, onTab = { tab = it }, openDeveloper,
                        openTerms = { readingTerms = true }, openLicenses = { readingLicenses = true }, openHelp = { readingHelp = true },
                    )
                }
            }
        }
        if (!outOfSupport && !showDeveloper) UpdateDialog(vm)
        WhatsNewDialog(vm)
        SnackbarHost(
            snackbar,
            Modifier
                .align(Alignment.BottomCenter)
                .navigationBarsPadding()
                .widthIn(max = 600.dp)
                .padding(start = Gap.Medium, end = Gap.Medium, bottom = if (vm.signedIn && !showDeveloper && !termsShown) 88.dp else Gap.Normal),
        ) { data ->
            Snackbar(
                data,
                containerColor = Fc.Control,
                contentColor = Fc.Text,
                shape = Corners.Control,
                modifier = Modifier.border(1.dp, Fc.LitEdge, Corners.Control).testTag("message"),
            )
        }
    }
}

@Composable
private fun MainScreen(
    vm: AppViewModel,
    tab: Tab,
    onTab: (Tab) -> Unit,
    openDeveloper: (() -> Unit)?,
    openTerms: () -> Unit,
    openLicenses: () -> Unit,
    openHelp: () -> Unit,
) {
    // Keep my account fresh while the app is open (new Bonus-hours requests must be seen within minutes).
    val lifecycleOwner = LocalLifecycleOwner.current
    LaunchedEffect(lifecycleOwner, vm.current?.key) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                delay(30_000)
                vm.refreshAccount()
            }
        }
    }
    val waiting = vm.account.overview?.requests?.size ?: 0
    Scaffold(
        containerColor = Fc.Background,
        bottomBar = { BottomTabs(tab, onTab, waiting) },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            // View only: this version can't rent, share or earn from ads any more (everything else still works).
            TooOldToRentShareBanner(vm)
            // Known problems from the FastCompute team (plain text; each can be closed).
            NoticeBanners(vm.notices, onDismiss = { vm.dismissNotice(it) })
            // The light in every screen title: Working / Offline / Updating.
            CompositionLocalProvider(LocalHubStatus provides vm.hubStatus) {
                val still = LocalReduceMotion.current
                // A quick cross-fade between tabs (nothing moves, so taps always land where they look).
                AnimatedContent(
                    targetState = tab,
                    transitionSpec = {
                        if (still) EnterTransition.None togetherWith ExitTransition.None
                        else fadeIn(tween(Motion.NORMAL, delayMillis = 60)) togetherWith fadeOut(tween(Motion.QUICK))
                    },
                    label = "tab",
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                ) { shownTab ->
                    Box(Modifier.fillMaxSize().leaving(shownTab != tab)) {
                        when (shownTab) {
                            Tab.Market -> MarketScreen(vm, openDeveloper)
                            Tab.History -> HistoryScreen(vm, openDeveloper)
                            Tab.Wallet -> WalletScreen(vm, openDeveloper, onOpenCredits = {
                                vm.historySegment = HistorySegment.Credits
                                onTab(Tab.History)
                            })
                            Tab.Me -> MeScreen(vm, openDeveloper, openHistory = {
                                vm.historySegment = HistorySegment.Mine
                                onTab(Tab.History)
                            }, openTerms = openTerms, openLicenses = openLicenses, openHelp = openHelp)
                        }
                    }
                }
            }
        }
    }
}

/** The four tabs at the bottom. Market gets an amber number while Bonus-hours requests wait for my answer. */
@Composable
private fun BottomTabs(tab: Tab, onTab: (Tab) -> Unit, waiting: Int) {
    Column {
        HorizontalDivider(color = Fc.Border, thickness = 1.dp)
        NavigationBar(containerColor = Fc.Raised, tonalElevation = 0.dp) {
            Tab.entries.forEach { t ->
                val selected = tab == t
                NavigationBarItem(
                    selected = selected,
                    onClick = { onTab(t) },
                    icon = {
                        BadgedBox(
                            badge = {
                                if (t == Tab.Market && waiting > 0) {
                                    Badge(
                                        containerColor = Fc.Warning,
                                        contentColor = Color.Black,
                                        modifier = Modifier
                                            .semantics { contentDescription = if (waiting == 1) "1 request waits for you" else "$waiting requests wait for you" }
                                            .testTag("requests_badge"),
                                    ) { Text(waiting.toString()) }
                                }
                            },
                        ) { Icon(painterResource(t.icon), contentDescription = null) }
                    },
                    label = {
                        Text(
                            t.label,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                            maxLines = 1,
                            onTextLayout = logIfCut(t.label),
                        )
                    },
                    modifier = Modifier.testTag("tab_" + t.name.lowercase()),
                    colors = NavigationBarItemDefaults.colors(
                        selectedIconColor = Color.White,
                        selectedTextColor = Fc.Text,
                        // A soft blue pill behind the chosen tab (white on it: 12:1).
                        indicatorColor = Fc.AccentEmphasis.copy(alpha = 0.32f),
                        unselectedIconColor = Fc.Muted,
                        unselectedTextColor = Fc.Muted,
                    ),
                )
            }
        }
    }
}

@Composable
private fun SignInScreen(vm: AppViewModel, openDeveloper: (() -> Unit)?) {
    val saved = vm.accounts
    BoxWithConstraints(
        Modifier
            .fillMaxSize()
            // A faint blue light behind the logo (it fades out long before the edges, so no line shows).
            .drawBehind {
                val center = Offset(size.width / 2f, size.height * 0.2f)
                val radius = size.maxDimension * 0.6f
                drawCircle(Brush.radialGradient(listOf(Fc.Accent.copy(alpha = 0.1f), Color.Transparent), center, radius), radius, center)
            }
            .systemBarsPadding(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .heightIn(min = maxHeight)
                .padding(horizontal = Gap.Large, vertical = Gap.Huge),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Column(Modifier.widthIn(max = 440.dp).fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                // The FastCompute word logo (light text for dark backgrounds), coming together like on the PC. Long-press
                // opens the Developer screen (debug builds).
                LogoComesTogether(
                    painterResource(R.drawable.logo_wordmark),
                    contentDescription = "FastCompute",
                    modifier = Modifier.fillMaxWidth(0.78f).heightIn(max = 88.dp).testTag("app_title").longPress(openDeveloper),
                )
                Spacer(Modifier.height(Gap.Normal))
                Text(
                    "See who is sharing computers right now and earn free credits.",
                    style = MaterialTheme.typography.bodyLarge,
                    color = Fc.Muted,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.appear(delayMillis = 200),
                )
                Spacer(Modifier.height(Gap.Large))
                FeatureList(Modifier.appear(delayMillis = 300))
                Spacer(Modifier.height(Gap.Large))
                // The ways in come together, so every account and the Google button show at the same time.
                Column(Modifier.fillMaxWidth().appear(delayMillis = 400), horizontalAlignment = Alignment.CenterHorizontally) {
                    if (saved.isNotEmpty()) {
                        // Accounts that are still saved on this phone: one tap to use them again.
                        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            saved.forEach { a -> ContinueAsButton(a, enabled = !vm.signInBusy, onClick = { vm.switchAccount(a.key) }) }
                        }
                        Spacer(Modifier.height(Gap.Medium))
                    }
                    GoogleButton(
                        text = if (saved.isEmpty()) "Sign in with Google" else "Continue with Google",
                        enabled = vm.googleConfigured && !vm.signInBusy,
                        onClick = { vm.askTermsBeforeGoogle() },
                    )
                    if (!vm.googleConfigured) {
                        Spacer(Modifier.height(Gap.Medium))
                        Muted("Google sign-in is not set up on this build", Modifier.testTag("google_not_set_up"), textAlign = TextAlign.Center)
                    }
                }
                val status = vm.signInStatus
                if (vm.signInBusy && status != null) {
                    Spacer(Modifier.height(Gap.Large))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(Modifier.size(18.dp), color = Fc.Accent, strokeWidth = 2.dp)
                        Spacer(Modifier.width(10.dp))
                        Muted(status, Modifier.testTag("signin_status"))
                    }
                }
                val error = vm.signInError
                if (error != null) {
                    Spacer(Modifier.height(Gap.Large))
                    Banner(error, Fc.Danger, Modifier.testTag("signin_error"))
                    // Sign-in did not work: find out which part of the connection is the problem.
                    if (!vm.connectionCheck.running && vm.connectionCheck.steps.isEmpty()) {
                        QuietButton(
                            "Check my connection",
                            onClick = { vm.checkConnection() },
                            color = Fc.AccentText,
                            icon = R.drawable.ic_wifi,
                            modifier = Modifier.testTag("check_connection"),
                        )
                    }
                }
                if (vm.connectionCheck.running || vm.connectionCheck.steps.isNotEmpty()) {
                    Spacer(Modifier.height(Gap.Medium))
                    ConnectionCheckCard(vm, showStart = false)
                }
                if (vm.hubConfig.isLocal) {
                    Spacer(Modifier.height(Gap.Large))
                    Muted("Local test hub: ${vm.hubConfig.url}", small = true, textAlign = TextAlign.Center)
                }
                if (openDeveloper != null) {
                    Spacer(Modifier.height(Gap.Large))
                    Muted("Developer: long-press the FastCompute title.", small = true, textAlign = TextAlign.Center)
                }
            }
        }
    }
}

/** Three short lines about what the app does, each with a picture, together on one card. */
@Composable
private fun FeatureList(modifier: Modifier = Modifier) {
    Column(
        modifier
            .fillMaxWidth()
            .clip(Corners.Card)
            .background(Fc.Surface)
            .border(1.dp, Fc.LitEdge, Corners.Card)
            .padding(horizontal = Gap.Normal, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(Gap.Medium),
    ) {
        Feature(R.drawable.ic_computer, Fc.AccentText, "Sharing and renting, live")
        Feature(R.drawable.ic_gift, Fc.Success, "Free credits for short ads")
        Feature(R.drawable.ic_shield, Fc.Warning, "Your rentals and your Trust Score")
    }
}

@Composable
private fun Feature(icon: Int, color: Color, text: String) {
    Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically) {
        IconTile(icon, color, size = 40.dp)
        Spacer(Modifier.width(Gap.Medium))
        Text(text, style = MaterialTheme.typography.bodyLarge, color = Fc.Text)
    }
}

@Composable
private fun ContinueAsButton(account: Account, enabled: Boolean, onClick: () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 64.dp)
            .pressScale(interaction, enabled = enabled, pressed = 0.985f)
            .clip(Corners.Card)
            .background(Fc.Surface)
            .border(1.dp, Fc.LitEdge, Corners.Card)
            .clickable(interactionSource = interaction, indication = ripple(), enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 10.dp)
            .testTag("continue_as"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Avatar(account.avatarUrl, account.displayName, size = 40.dp)
        Spacer(Modifier.width(Gap.Medium))
        Column(Modifier.weight(1f)) {
            val title = "Continue as ${account.displayName}"
            Text(
                title,
                style = MaterialTheme.typography.titleSmall,
                color = Fc.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                onTextLayout = logIfCut(title),
            )
            account.email?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = Fc.Muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Spacer(Modifier.width(Gap.Small))
        Icon(painterResource(R.drawable.ic_chevron_right), contentDescription = null, tint = Fc.Muted, modifier = Modifier.size(20.dp))
    }
}

/** Google's own dark button style: a dark fill, a grey border, the "G" and light words. */
@Composable
private fun GoogleButton(text: String, enabled: Boolean, onClick: () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .pressScale(interaction, enabled = enabled)
            .clip(Corners.Pill)
            .background(GoogleFill)
            .border(1.dp, if (enabled) GoogleBorder else Fc.Border, Corners.Pill)
            .clickable(interactionSource = interaction, indication = ripple(), enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = Gap.Normal)
            .testTag("signin_google"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        Image(painterResource(R.drawable.ic_google), contentDescription = null, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(Gap.Medium))
        Text(
            text,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.Medium,
            color = if (enabled) GoogleText else Fc.Muted,
            maxLines = 1,
            onTextLayout = logIfCut(text),
        )
    }
}

private val GoogleFill = Color(0xFF131314)
private val GoogleBorder = Color(0xFF8E918F)
private val GoogleText = Color(0xFFE3E3E3)
