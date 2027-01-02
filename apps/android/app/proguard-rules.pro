# Keep readable stack trace line numbers and filenames for crash diagnostics
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# Preserve @JavascriptInterface annotation and all JS bridge methods on RelayJsBridge
-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.relay.messenger.MainActivity$RelayJsBridge { *; }

# Keep Android manifest components intact for reflection and system invocation
-keep public class com.relay.messenger.MainActivity
-keep public class com.relay.messenger.IncomingCallActivity
-keep public class com.relay.messenger.IncomingCallService
-keep public class com.relay.messenger.RelayBackgroundService
-keep public class com.relay.messenger.RelayBootReceiver
-keep public class com.relay.messenger.CallActionReceiver
-keep public class com.relay.messenger.RelayMessagingService

# Keep updater singleton and WebView / Firebase Messaging support classes
-keep class com.relay.messenger.AppUpdater { *; }
-keep class com.relay.messenger.OriginSecurity { *; }
-keep class androidx.webkit.** { *; }
-dontwarn androidx.webkit.**
-keep class com.google.firebase.messaging.** { *; }
-keep class com.google.firebase.iid.** { *; }
-dontwarn com.google.firebase.**
