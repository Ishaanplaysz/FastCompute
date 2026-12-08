plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.kotlin.android) apply false
    alias(libs.plugins.kotlin.compose) apply false
}

// When the project sits in a OneDrive folder, keep build outputs in %LOCALAPPDATA%\FastCompute\android-build
// (like scripts/dev.mjs does for node_modules): OneDrive should not sync or lock hundreds of MB of build files.
val oneDriveRoots = listOf("OneDrive", "OneDriveCommercial", "OneDriveConsumer")
    .mapNotNull { System.getenv(it) }
    .filter { it.isNotBlank() }
    .map { File(it).absolutePath.lowercase() }
val localAppData: String? = System.getenv("LOCALAPPDATA")
// Store builds (-Pfastcompute.store=<name>, see app/build.gradle.kts) get their own folder, so they never mix with the
// GitHub build's files.
val storeName: String? = providers.gradleProperty("fastcompute.store").orNull?.takeIf { Regex("^[a-z]{2,20}$").matches(it) }
if (localAppData != null && oneDriveRoots.any { rootDir.absolutePath.lowercase().startsWith(it) }) {
    val outside = File(localAppData, if (storeName == null) "FastCompute/android-build" else "FastCompute/android-build-$storeName")
    allprojects {
        layout.buildDirectory.set(File(outside, if (this == rootProject) "root" else name))
    }
}
