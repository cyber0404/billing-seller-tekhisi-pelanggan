
plugins {
    alias(libs.plugins.android.application)
}

android {
    namespace = "net.gobes.billing"
    compileSdk = 36

    defaultConfig {
        applicationId = "net.gobes.billing"
        minSdk = 24
        targetSdk = 36
        versionCode = 47
        versionName = "1.6.5"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        create("release") {
            storeType = "JKS"
            storeFile = file(System.getenv("GOBESNET_KEYSTORE_PATH") ?: "../gobesnet-billing-release.jks")
            storePassword = System.getenv("GOBESNET_KEYSTORE_PASSWORD") ?: ""
            keyAlias = System.getenv("GOBESNET_KEY_ALIAS") ?: "gobesnet-billing"
            keyPassword = System.getenv("GOBESNET_KEY_PASSWORD") ?: System.getenv("GOBESNET_KEYSTORE_PASSWORD") ?: ""
            enableV1Signing = true
            enableV2Signing = true
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    flavorDimensions += "distribution"
    productFlavors {
        create("play") {
            dimension = "distribution"
            // Varian Google Play: update hanya lewat Play Store,
            // tanpa izin install APK dari luar Play.
            buildConfigField("boolean", "PLAY_STORE", "true")
        }
        create("sideload") {
            dimension = "distribution"
            // Varian instal manual (APK): tombol Cek Update satu tombol
            // tetap mengunduh & memasang APK dari server billing.
            buildConfigField("boolean", "PLAY_STORE", "false")
        }
    }
    buildFeatures {
        viewBinding = true
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("androidx.swiperefreshlayout:swiperefreshlayout:1.1.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.8.4")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.4")
    implementation("androidx.activity:activity-ktx:1.9.1")
    implementation("androidx.fragment:fragment-ktx:1.8.2")
    // Cadangan polling notifikasi: JobScheduler bawaan Android,
    // tanpa dependensi tambahan agar APK tetap ringan.

    // Retrofit & OkHttp
    implementation("com.squareup.retrofit2:retrofit:2.11.0")
    implementation("com.squareup.retrofit2:converter-gson:2.11.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.squareup.okhttp3:logging-interceptor:4.12.0")
    implementation("com.google.code.gson:gson:2.11.0")
    implementation("com.google.zxing:core:3.5.3")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    testImplementation("junit:junit:4.13.2")
}
