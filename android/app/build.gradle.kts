import groovy.json.JsonSlurper
import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

// Google sign-in reuses the desktop app's Google OAuth client (the same file the desktop app uses):
// %LOCALAPPDATA%\FastCompute\config.json -> "googleClientFile" -> installed.client_id / client_secret.
// The values only go into the generated BuildConfig (in the build folder); they are never written to
// tracked files or printed. Without the file the app builds fine and says Google sign-in is not set up.
fun readGoogleClient(): Pair<String, String>? {
    val localAppData = System.getenv("LOCALAPPDATA") ?: return null
    val configFile = File(localAppData, "FastCompute/config.json")
    if (!configFile.isFile) return null
    return try {
        val config = JsonSlurper().parse(configFile) as? Map<*, *> ?: return null
        val clientPath = config["googleClientFile"] as? String ?: return null
        val clientFile = File(clientPath)
        if (!clientFile.isFile) return null
        val json = JsonSlurper().parse(clientFile) as? Map<*, *> ?: return null
        val client = (json["installed"] ?: json["web"]) as? Map<*, *> ?: return null
        val id = client["client_id"] as? String
        val secret = client["client_secret"] as? String
        if (id.isNullOrBlank() || secret.isNullOrBlank()) null else id to secret
    } catch (e: Exception) {
        logger.warn("FastCompute: could not read the Google client file (${e.javaClass.simpleName}); Google sign-in will be off")
        null
    }
}

fun javaString(value: String): String =
    "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

// -Pfastcompute.noGoogleClient builds without Google sign-in (to check the "not set up" screen).
val googleClient = if (providers.gradleProperty("fastcompute.noGoogleClient").isPresent) null else readGoogleClient()

// -Pfastcompute.store=play builds the phone app for an app store (Google Play, Samsung, Xiaomi). App stores install the updates,
// so the app's own updater and its permission to install apps are left out (src/store/AndroidManifest.xml), and
// "Update now" opens the store. Without it, this is the GitHub build, which updates itself.
val consentTest: String? = providers.gradleProperty("fastcompute.consentTest").orNull
    ?.also { require(it in setOf("eea", "us", "other")) { "fastcompute.consentTest must be eea, us or other" } }
val storeName: String? = providers.gradleProperty("fastcompute.store").orNull
    ?.also { require(Regex("^[a-z]{2,20}$").matches(it)) { "fastcompute.store must be a short lowercase name, for example getapps" } }

// Shared with scripts/release.js. A desktop patch must not change any of these values.
val mobileRelease = JsonSlurper().parse(rootProject.file("release.json")) as Map<*, *>
val hubVersion = mobileRelease["hubVersion"] as String

// Release signing: only when %LOCALAPPDATA%\FastCompute\release-keys\android-signing.properties exists (keys
// storeFile, storePassword, keyAlias, keyPassword). That file is never committed, and the passwords are never printed.
val releaseSigning: Properties? = System.getenv("LOCALAPPDATA")
    ?.let { File(it, "FastCompute/release-keys/android-signing.properties") }
    ?.takeIf { it.isFile }
    ?.let { f -> Properties().apply { f.inputStream().use { load(it) } } }
    ?.takeIf { p -> listOf("storeFile", "storePassword", "keyAlias", "keyPassword").all { !p.getProperty(it).isNullOrBlank() } }

android {
    namespace = "com.fastcompute.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.fastcompute.app"
        minSdk = 26
        targetSdk = 36
        versionCode = mobileRelease["versionCode"] as Int
        versionName = mobileRelease["version"] as String
        buildConfigField("String", "HUB_VERSION", javaString(hubVersion))
        manifestPlaceholders["hubVersion"] = hubVersion

        buildConfigField("String", "GOOGLE_CLIENT_ID", javaString(googleClient?.first ?: ""))
        buildConfigField("String", "GOOGLE_CLIENT_SECRET", javaString(googleClient?.second ?: ""))
        // The GitHub build updates itself; store builds leave updates to the store.
        buildConfigField("Boolean", "SELF_UPDATE", (storeName == null).toString())
        // Google's official AdMob TEST ids: debug builds (emulator, tests) never show real ads.
        manifestPlaceholders["admobAppId"] = "ca-app-pub-3940256099942544~3347511713"
        buildConfigField("String", "ADMOB_REWARDED_UNIT_ID", javaString("ca-app-pub-3940256099942544/5224354917"))
        // Debug builds only: -Pfastcompute.consentTest=eea (or us, other) makes Google's consent form act as if the
        // phone were there. Emulators are test devices already; a real phone also needs
        // -Pfastcompute.consentTestDevice=<hashed id from logcat>. Release builds ignore both (ConsentManager.kt).
        buildConfigField("String", "CONSENT_TEST_GEOGRAPHY", javaString(consentTest ?: ""))
        buildConfigField("String", "CONSENT_TEST_DEVICE", javaString(providers.gradleProperty("fastcompute.consentTestDevice").orNull ?: ""))
    }

    signingConfigs {
        if (releaseSigning != null) {
            create("release") {
                val store = File(releaseSigning.getProperty("storeFile"))
                storeFile = if (store.isAbsolute) store else File(System.getenv("LOCALAPPDATA"), "FastCompute/release-keys/${store.path}")
                storePassword = releaseSigning.getProperty("storePassword")
                keyAlias = releaseSigning.getProperty("keyAlias")
                keyPassword = releaseSigning.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (releaseSigning != null) signingConfig = signingConfigs.getByName("release")
            // The real AdMob app and its rewarded ad unit "Get credits" (50 credits); see ADMOB.md.
            manifestPlaceholders["admobAppId"] = "ca-app-pub-5413014537901773~6555602698"
            buildConfigField("String", "ADMOB_REWARDED_UNIT_ID", javaString("ca-app-pub-5413014537901773/3943036744"))
            // Never test the consent form in a release build.
            buildConfigField("String", "CONSENT_TEST_GEOGRAPHY", javaString(""))
            buildConfigField("String", "CONSENT_TEST_DEVICE", javaString(""))
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }

    // The Terms come from one place for the PC and the phone: legal/terms.txt at the repo root (assets/terms.txt).
    sourceSets {
        getByName("main") {
            assets.srcDirs("../../legal", "../../support")
        }
        // Store builds: this manifest takes out the updater's permission and file provider.
        if (storeName != null) {
            getByName("debug") { manifest.srcFile("src/store/AndroidManifest.xml") }
            getByName("release") { manifest.srcFile("src/store/AndroidManifest.xml") }
        }
    }
}

// Release builds are named FastCompute-V<version>.apk, store builds FastCompute-V<version>-<store>.apk
// (debug builds keep app-debug.apk for the test scripts).
android.applicationVariants.configureEach {
    if (buildType.name == "release") {
        outputs.configureEach {
            (this as com.android.build.gradle.internal.api.BaseVariantOutputImpl).outputFileName =
                if (storeName == null) "FastCompute-V$versionName.apk" else "FastCompute-V$versionName-$storeName.apk"
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.graphics)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.compose.foundation)
    implementation(libs.compose.material3)
    implementation(libs.activity.compose)
    implementation(libs.core.ktx)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.lifecycle.viewmodel.compose)
    implementation(libs.browser)
    implementation(libs.play.services.ads)
    // Google's consent form (EEA, UK, Switzerland) before any ad: see ads/ConsentManager.kt and ADMOB.md.
    implementation(libs.user.messaging.platform)
    implementation(libs.coroutines.android)
    debugImplementation(libs.compose.ui.tooling)

    testImplementation(libs.junit)
    testImplementation(libs.org.json)
}

// Me > "Open-source licenses": the real list of libraries in each build, made at build time from Gradle's
// dependency graph and each library's POM file (name, version, license). Written to assets/licenses/libraries.json.
abstract class LicensesTask : DefaultTask() {
    @get:Input
    abstract val configurationName: Property<String>

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    private class Pom(val name: String?, val url: String?, val licenses: List<Pair<String, String?>>, val parent: List<String>?)

    private fun readPom(file: File): Pom {
        val doc = javax.xml.parsers.DocumentBuilderFactory.newInstance().apply { isNamespaceAware = false }.newDocumentBuilder().parse(file)
        val root = doc.documentElement
        fun child(e: org.w3c.dom.Element, tag: String): org.w3c.dom.Element? =
            (0 until e.childNodes.length).map { e.childNodes.item(it) }.filterIsInstance<org.w3c.dom.Element>().firstOrNull { it.tagName == tag }
        fun text(e: org.w3c.dom.Element?, tag: String): String? = e?.let { child(it, tag) }?.textContent?.trim()?.takeIf { it.isNotEmpty() }
        val licenses = child(root, "licenses")?.let { ls ->
            (0 until ls.childNodes.length).map { ls.childNodes.item(it) }.filterIsInstance<org.w3c.dom.Element>()
                .filter { it.tagName == "license" }.mapNotNull { l -> text(l, "name")?.let { it to text(l, "url") } }
        }.orEmpty()
        val parent = child(root, "parent")?.let { p -> listOfNotNull(text(p, "groupId"), text(p, "artifactId"), text(p, "version")).takeIf { it.size == 3 } }
        return Pom(text(root, "name"), text(root, "url"), licenses, parent)
    }

    private fun pomFile(group: String, module: String, version: String): File? =
        project.dependencies.createArtifactResolutionQuery()
            .forModule(group, module, version)
            .withArtifacts(org.gradle.maven.MavenModule::class.java, org.gradle.maven.MavenPomArtifact::class.java)
            .execute().resolvedComponents.flatMap { it.getArtifacts(org.gradle.maven.MavenPomArtifact::class.java) }
            .filterIsInstance<org.gradle.api.artifacts.result.ResolvedArtifactResult>().firstOrNull()?.file

    private fun json(s: String?): String = if (s == null) "null" else buildString {
        append('"')
        for (c in s) when {
            c == '"' -> append("\\\"")
            c == '\\' -> append("\\\\")
            c == '\n' -> append("\\n")
            c < ' ' -> append(String.format("\\u%04x", c.code))
            else -> append(c)
        }
        append('"')
    }

    @TaskAction
    fun generate() {
        val ids = project.configurations.getByName(configurationName.get()).incoming.resolutionResult.allComponents
            .mapNotNull { it.id as? org.gradle.api.artifacts.component.ModuleComponentIdentifier }
            .distinctBy { "${it.group}:${it.module}" }
            .sortedBy { "${it.group}:${it.module}" }
        val rows = ids.map { id ->
            var pom = pomFile(id.group, id.module, id.version)?.let { readPom(it) }
            val name = pom?.name
            val url = pom?.url
            // Many POMs keep the license in a parent POM.
            var hops = 0
            while (pom != null && pom.licenses.isEmpty() && pom.parent != null && hops < 4) {
                val (g, a, v) = pom.parent!!
                pom = pomFile(g, a, v)?.let { readPom(it) }
                hops++
            }
            val license = pom?.licenses?.firstOrNull()
            "{\"group\":${json(id.group)},\"artifact\":${json(id.module)},\"version\":${json(id.version)},\"name\":${json(name)}," +
                "\"url\":${json(url)},\"license\":${json(license?.first)},\"licenseUrl\":${json(license?.second)}}"
        }
        val out = outputDir.get().asFile.resolve("licenses")
        out.mkdirs()
        out.resolve("libraries.json").writeText(rows.joinToString(",\n", "[\n", "\n]\n"), Charsets.UTF_8)
        logger.lifecycle("FastCompute: ${rows.size} libraries listed for ${configurationName.get()}")
    }
}

androidComponents {
    onVariants { variant ->
        val name = variant.name.replaceFirstChar { it.uppercase() }
        val task = tasks.register<LicensesTask>("generate${name}LicenseList") {
            configurationName.set("${variant.name}RuntimeClasspath")
            outputs.upToDateWhen { false }
            notCompatibleWithConfigurationCache("reads the dependency graph and POM files")
        }
        variant.sources.assets?.addGeneratedSourceDirectory(task, LicensesTask::outputDir)
    }
}