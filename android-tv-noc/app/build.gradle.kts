plugins {
    id("com.android.application")
}

android {
    namespace = "net.gobes.nocdisplay"
    compileSdk = 35

    defaultConfig {
        applicationId = "net.gobes.nocdisplay"
        minSdk = 23
        targetSdk = 35
        versionCode = 8
        versionName = "1.0.7"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        create("release") {
            storeType = "JKS"
            storeFile = file(System.getenv("GOBESNET_KEYSTORE_PATH") ?: "../../android-app/gobesnet-billing-release.jks")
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

    buildFeatures {
        viewBinding = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.8.4")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.4")
    testImplementation("junit:junit:4.13.2")
}
