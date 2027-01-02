plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Automatically activate Firebase google-services when app/google-services.json is placed here.
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}

android {
    namespace = "com.relay.messenger"
    compileSdk = 35

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        applicationId = "com.relay.messenger"
        minSdk = 26
        targetSdk = 35
        versionCode = 6
        versionName = "1.2.3"
    }

    flavorDimensions += "distribution"
    productFlavors {
        create("direct") {
            dimension = "distribution"
            buildConfigField("boolean", "ENABLE_SELF_UPDATER", "true")
        }
        create("playStore") {
            dimension = "distribution"
            buildConfigField("boolean", "ENABLE_SELF_UPDATER", "false")
        }
    }

    val ksPath = System.getenv("ANDROID_KEYSTORE_PATH") ?: System.getenv("RELAY_KEYSTORE_PATH")
    val ksPass = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: System.getenv("RELAY_KEYSTORE_PASSWORD")
    val keyAliasEnv = System.getenv("ANDROID_KEY_ALIAS") ?: System.getenv("RELAY_KEY_ALIAS")
    val keyPass = System.getenv("ANDROID_KEY_PASSWORD") ?: System.getenv("RELAY_KEY_PASSWORD")
    val hasReleaseSigning =
        !ksPath.isNullOrBlank() &&
            !ksPass.isNullOrBlank() &&
            !keyAliasEnv.isNullOrBlank() &&
            !keyPass.isNullOrBlank() &&
            file(ksPath).exists()

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(ksPath!!)
                storePassword = ksPass
                keyAlias = keyAliasEnv
                keyPassword = keyPass
                enableV1Signing = false
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    gradle.taskGraph.whenReady {
        val runsReleasePackaging = allTasks.any { task ->
            val name = task.name
            (name.startsWith("assemble") || name.startsWith("bundle") || name.startsWith("package")) &&
                name.contains("Release")
        }
        if (runsReleasePackaging && !hasReleaseSigning) {
            throw GradleException(
                "Missing required Android production signing credentials " +
                    "(ANDROID_KEYSTORE_PATH, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD). " +
                    "Refusing to produce an unsigned or debug-signed release APK."
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation(platform("com.google.firebase:firebase-bom:33.7.0"))
    implementation("com.google.firebase:firebase-messaging-ktx")
    testImplementation("junit:junit:4.13.2")
}
