# ----------------------------------------------------
# Proguard / R8 Configuration for GobesNet Billing
# ----------------------------------------------------

# Keep line numbers and file names for clear debugging in Play Console
-renamesourcefileattribute SourceFile
-keepattributes SourceFile,LineNumberTable

# Keep Annotations and Signatures for Generics / Reflection
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod
-keepattributes RuntimeVisibleAnnotations,RuntimeVisibleParameterAnnotations

# ----------------------------------------------------
# Application Data Models (Preserve fields for Gson)
# ----------------------------------------------------
-keep class net.gobes.billing.data.model.** { *; }
-keepclassmembers class net.gobes.billing.data.model.** { <fields>; }
-keep class net.gobes.billing.data.api.** { *; }
-keepclassmembers class net.gobes.billing.data.api.** { *; }

# ----------------------------------------------------
# WebView & JavaScript Interface Bridge
# ----------------------------------------------------
-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class net.gobes.billing.bridge.** { *; }
-keepclassmembers class net.gobes.billing.bridge.** { *; }

# ----------------------------------------------------
# Retrofit 2
# ----------------------------------------------------
-dontwarn retrofit2.**
-keep class retrofit2.** { *; }
-keepclasseswithmembers class * {
    @retrofit2.http.* <methods>;
}

# ----------------------------------------------------
# Gson
# ----------------------------------------------------
-dontwarn com.google.gson.**
-keep class com.google.gson.** { *; }
-keep class * implements com.google.gson.TypeAdapter
-keep class * implements com.google.gson.TypeAdapterFactory
-keep class * implements com.google.gson.JsonSerializer
-keep class * implements com.google.gson.JsonDeserializer

# ----------------------------------------------------
# OkHttp & Okio
# ----------------------------------------------------
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-keepnames class okhttp3.internal.publicsuffix.PublicSuffixDatabase

# ----------------------------------------------------
# ZXing Barcode / QR Scanner
# ----------------------------------------------------
-dontwarn com.google.zxing.**
-keep class com.google.zxing.** { *; }
-keep class com.journeyapps.barcodescanner.** { *; }
-keepclassmembers class com.journeyapps.barcodescanner.** { *; }

# ----------------------------------------------------
# AndroidX & Coroutines
# ----------------------------------------------------
-dontwarn androidx.**
-dontwarn kotlinx.coroutines.**
