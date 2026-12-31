plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

android {
    namespace = "dev.notabene.nb_app"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        applicationId = "dev.notabene.remote"
        minSdk = 24
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    // release builds are signed with the author's keystore (scripts/mobile-apk.sh), so a newer APK installs over the
    // older one; without NB_KEYSTORE_FILE a release build falls back to the debug key.
    val keystore = System.getenv("NB_KEYSTORE_FILE")
    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = file(keystore)
                storeType = "PKCS12"
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = "nota-bene"
                keyPassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName(if (keystore != null) "release" else "debug")
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

// a release is for arm64 only (scripts/mobile-apk.sh): the plugins' libraries for other processors stay out, or Android would
// install it where the app itself cannot run
androidComponents {
    onVariants(selector().withBuildType("release")) {
        it.packaging.jniLibs.excludes.addAll("lib/armeabi-v7a/**", "lib/x86/**", "lib/x86_64/**")
    }
}

flutter {
    source = "../.."
}

dependencies {
    // the 15-minute check while the app is away (CheckWorker)
    implementation("androidx.work:work-runtime:2.10.1")
}
