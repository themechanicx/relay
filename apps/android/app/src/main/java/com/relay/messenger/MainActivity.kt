package com.relay.messenger

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.OpenableColumns
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.util.Base64
import android.view.ViewGroup
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URLEncoder
import java.util.Locale

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var pendingShareJson: String = ""
    private var pendingGoogleCode: String = ""
    private var pendingGoogleMode: String = "login"
    private var speechRecognizer: SpeechRecognizer? = null
    private var speechActive: Boolean = false
    private var speechLang: String = "en-US"
    private var tts: TextToSpeech? = null
    private var ttsReady: Boolean = false
    private var pendingTts: Pair<String, String>? = null
    private var lastAutoUpdateCheckMs: Long = 0L
    @Volatile
    private var currentPageOrigin: String = ""

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val cb = fileUploadCallback
            fileUploadCallback = null
            if (cb == null) return@registerForActivityResult
            val data = result.data
            if (result.resultCode != RESULT_OK || data == null) {
                cb.onReceiveValue(null)
                return@registerForActivityResult
            }
            val clip = data.clipData
            if (clip != null && clip.itemCount > 0) {
                cb.onReceiveValue(Array(clip.itemCount) { i -> clip.getItemAt(i).uri })
            } else {
                cb.onReceiveValue(data.data?.let { arrayOf(it) })
            }
        }

    private val permissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            // Permissions updated; WebView prompts will now succeed cleanly.
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        NotificationChannels.ensureAll(this)
        requestRuntimePermissions()
        refreshFcmTokenIfConfigured()
        startBackgroundServiceIfSignedIn()

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.cacheMode = WebSettings.LOAD_DEFAULT
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.userAgentString = "${settings.userAgentString} AllGoodAndroid/1.2"

            addJavascriptInterface(RelayJsBridge(), "RelayNative")

            webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                    super.onPageStarted(view, url, favicon)
                    currentPageOrigin = extractOrigin(url)
                }

                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    val scheme = uri.scheme?.lowercase().orEmpty()
                    if (OriginSecurity.shouldKeepInWebView(uri.toString())) {
                        return false
                    }
                    if (scheme == "https" || scheme == "http" || scheme == "mailto" || scheme == "tel" || scheme == "sms") {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, uri))
                        } catch (_: Throwable) {
                        }
                    }
                    return true
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    currentPageOrigin = extractOrigin(url)
                    deliverPendingShareToJs()
                    deliverPendingGoogleAuthToJs()
                    deliverUpdateStateToJs(AppUpdater.getStateJson())
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest?) {
                    request ?: return
                    val origin = extractOrigin(request.origin?.toString())
                    runOnUiThread {
                        if (origin in TRUSTED_ORIGINS) {
                            request.grant(request.resources)
                        } else {
                            request.deny()
                        }
                    }
                }

                override fun onGeolocationPermissionsShowPrompt(
                    origin: String?,
                    callback: GeolocationPermissions.Callback?
                ) {
                    val allowed = extractOrigin(origin) in TRUSTED_ORIGINS
                    callback?.invoke(origin, allowed, false)
                }

                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    fileUploadCallback?.onReceiveValue(null)
                    fileUploadCallback = filePathCallback
                    val chooser = fileChooserParams?.createIntent() ?: return false
                    return try {
                        fileChooserLauncher.launch(chooser)
                        true
                    } catch (_: Throwable) {
                        fileUploadCallback = null
                        false
                    }
                }
            }
        }

        // Automatically adapt WebView bounds to every Android device's status bar,
        // display cutout / punch-hole, bottom gesture / nav bar, and soft keyboard (Android 15+).
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        val rootContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0B1018"))
            addView(
                webView,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                )
            )
        }
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(rootContainer)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack()
                else moveTaskToBack(true)
            }
        })

        val initialUrl = handleIncomingIntent(intent) ?: RELAY_START_URL
        webView.loadUrl(initialUrl)

        AppUpdater.cleanupObsoleteCache(applicationContext)
        AppUpdater.setListener { json -> deliverUpdateStateToJs(json) }
        Handler(Looper.getMainLooper()).postDelayed({
            lastAutoUpdateCheckMs = System.currentTimeMillis()
            AppUpdater.checkForUpdates(applicationContext, manual = false)
        }, 4_000L)
    }

    override fun onDestroy() {
        stopNativeSpeech()
        try {
            tts?.stop()
            tts?.shutdown()
        } catch (_: Throwable) {
        }
        tts = null
        ttsReady = false
        pendingTts = null
        AppUpdater.setListener(null)
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val navUrl = handleIncomingIntent(intent)
        if (navUrl != null) {
            webView.loadUrl(navUrl)
        } else if (pendingShareJson.isNotBlank()) {
            deliverPendingShareToJs()
        }
    }

    private fun handleIncomingIntent(intent: Intent?): String? {
        intent ?: return null
        val answerCallId = intent.getStringExtra(EXTRA_ANSWER_CALL_ID)
        if (!answerCallId.isNullOrBlank()) {
            IncomingCallManager.markHandledAndStop(this, answerCallId)
        }

        val dataUri = intent.data
        if (dataUri != null && (dataUri.scheme == "allgood" || dataUri.scheme == "relay") && dataUri.host == "google-callback") {
            val code = dataUri.getQueryParameter("code").orEmpty()
            val rawMode = dataUri.getQueryParameter("mode").orEmpty()
            val mode = if (rawMode == "merge") "merge" else "login"
            if (code.isNotBlank()) {
                pendingGoogleCode = code
                pendingGoogleMode = mode
                deliverPendingGoogleAuthToJs()
            }
            return null
        }

        val navUrl = intent.getStringExtra(EXTRA_NAV_URL)
        val safeNavUrl = OriginSecurity.sanitizeNavUrl(navUrl)
        if (safeNavUrl != null) {
            return safeNavUrl
        }

        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            val payload = JSONObject()
            val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty()
            val text = intent.getStringExtra(Intent.EXTRA_TEXT).orEmpty()
            if (subject.isNotBlank()) payload.put("title", subject)
            if (text.isNotBlank()) payload.put("text", text)

            val uris = mutableListOf<Uri>()
            if (intent.action == Intent.ACTION_SEND) {
                val streamUri = getParcelableUri(intent, Intent.EXTRA_STREAM)
                if (streamUri != null) uris.add(streamUri)
            } else {
                val list = getParcelableUriList(intent, Intent.EXTRA_STREAM)
                if (list != null) uris.addAll(list)
            }

            if (uris.isNotEmpty()) {
                val filesJson = JSONArray()
                for (uri in uris.take(5)) {
                    try {
                        val mime = contentResolver.getType(uri) ?: "application/octet-stream"
                        val name = resolveFileName(uri)
                        val bytes = readBytesLimited(uri, 8 * 1024 * 1024)
                        if (bytes != null) {
                            filesJson.put(
                                JSONObject().apply {
                                    put("name", name)
                                    put("mime", mime)
                                    put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP))
                                }
                            )
                        }
                    } catch (_: Throwable) {
                    }
                }
                if (filesJson.length() > 0) payload.put("files", filesJson)
            }
            if (payload.length() > 0) {
                pendingShareJson = payload.toString()
            }
        }
        return null
    }

    @Suppress("DEPRECATION")
    private fun getParcelableUri(intent: Intent, key: String): Uri? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(key, Uri::class.java)
        } else {
            intent.getParcelableExtra(key)
        }
    }

    @Suppress("DEPRECATION")
    private fun getParcelableUriList(intent: Intent, key: String): ArrayList<Uri>? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(key, Uri::class.java)
        } else {
            intent.getParcelableArrayListExtra(key)
        }
    }

    private fun resolveFileName(uri: Uri): String {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) {
                    val v = c.getString(idx)
                    if (!v.isNullOrBlank()) return v
                }
            }
        }
        return uri.lastPathSegment?.substringAfterLast('/') ?: "shared-file"
    }

    private fun readBytesLimited(uri: Uri, maxBytes: Int): ByteArray? {
        contentResolver.openInputStream(uri)?.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            var total = 0
            while (true) {
                val read = input.read(buf)
                if (read <= 0) break
                total += read
                if (total > maxBytes) return null
                out.write(buf, 0, read)
            }
            return out.toByteArray()
        }
        return null
    }

    private fun extractOrigin(rawUrl: String?): String = OriginSecurity.extractOrigin(rawUrl)

    private fun isTrustedRelayOrigin(): Boolean = OriginSecurity.isBridgeCallAllowed(currentPageOrigin)

    private fun deliverPendingShareToJs() {
        val raw = pendingShareJson
        if (raw.isBlank() || !isTrustedRelayOrigin()) return
        val quoted = JSONObject.quote(raw)
        webView.post {
            if (!isTrustedRelayOrigin()) return@post
            webView.evaluateJavascript(
                "if (window.__relayReceiveShare) { window.__relayReceiveShare($quoted); 'ok'; } else { 'pending'; }"
            ) { result ->
                if (result == "\"ok\"" && pendingShareJson == raw) {
                    pendingShareJson = ""
                }
            }
        }
    }

    private fun deliverPendingGoogleAuthToJs() {
        val code = pendingGoogleCode
        if (code.isBlank() || !isTrustedRelayOrigin()) return
        val mode = if (pendingGoogleMode == "merge") "merge" else "login"
        val quotedCode = JSONObject.quote(code)
        val quotedMode = JSONObject.quote(mode)
        webView.post {
            if (!isTrustedRelayOrigin()) return@post
            webView.evaluateJavascript(
                "if (window.__relayCompleteNativeGoogleAuth) { window.__relayCompleteNativeGoogleAuth($quotedCode, $quotedMode); 'ok'; } else { 'pending'; }"
            ) { result ->
                if (result == "\"ok\"" && pendingGoogleCode == code) {
                    pendingGoogleCode = ""
                }
            }
        }
    }

    private fun requestRuntimePermissions() {
        val needed = mutableListOf(
            Manifest.permission.CAMERA,
            Manifest.permission.RECORD_AUDIO
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        val missing = needed.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) {
            permissionLauncher.launch(missing.toTypedArray())
        }

        // Android 14+ full-screen incoming call permission check (prompt once automatically)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val prefs = getSharedPreferences(RelayMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
            if (!nm.canUseFullScreenIntent() && !prefs.getBoolean("asked_fsi", false)) {
                prefs.edit().putBoolean("asked_fsi", true).apply()
                try {
                    startActivity(
                        Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT).apply {
                            data = Uri.parse("package:$packageName")
                        }
                    )
                } catch (_: Throwable) {
                }
            }
        }

        // Prompt once to exempt Relay from aggressive Doze killing the background call stream
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            val prefs = getSharedPreferences(RelayMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
            if (!pm.isIgnoringBatteryOptimizations(packageName) && !prefs.getBoolean("asked_battery_opt", false)) {
                prefs.edit().putBoolean("asked_battery_opt", true).apply()
                try {
                    startActivity(
                        Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                            data = Uri.parse("package:$packageName")
                        }
                    )
                } catch (_: Throwable) {
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        isInForeground = true
        val now = System.currentTimeMillis()
        if (lastAutoUpdateCheckMs > 0L && now - lastAutoUpdateCheckMs > 300_000L) {
            lastAutoUpdateCheckMs = now
            AppUpdater.checkForUpdates(applicationContext, manual = false)
        }
    }

    override fun onPause() {
        isInForeground = false
        super.onPause()
    }

    private fun deliverUpdateStateToJs(json: String) {
        if (!isTrustedRelayOrigin()) return
        val quoted = JSONObject.quote(json)
        runOnUiThread {
            if (!isTrustedRelayOrigin()) return@runOnUiThread
            webView.evaluateJavascript(
                "if (window.__relayNativeUpdateState) { window.__relayNativeUpdateState($quoted); }",
                null
            )
        }
    }

    private fun emitSpeechResult(text: String, isFinal: Boolean) {
        if (!isTrustedRelayOrigin()) return
        val quoted = JSONObject.quote(text)
        webView.post {
            if (!isTrustedRelayOrigin()) return@post
            webView.evaluateJavascript(
                "if (window.__relayNativeSpeechResult) { window.__relayNativeSpeechResult($quoted, $isFinal); }",
                null
            )
        }
    }

    private fun emitSpeechError(errorCode: String) {
        if (!isTrustedRelayOrigin()) return
        val quoted = JSONObject.quote(errorCode)
        webView.post {
            if (!isTrustedRelayOrigin()) return@post
            webView.evaluateJavascript(
                "if (window.__relayNativeSpeechError) { window.__relayNativeSpeechError($quoted); }",
                null
            )
        }
    }

    private fun createSpeechIntent(bcp47: String): Intent =
        Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, bcp47)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, bcp47)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }

    private fun speakNativeText(text: String, bcp47: String) {
        val clean = text.trim().take(500)
        if (clean.isBlank()) return
        val langTag = bcp47.ifBlank { "en-US" }
        runOnUiThread {
            val engine = tts
            if (engine != null && ttsReady) {
                try {
                    engine.language = Locale.forLanguageTag(langTag)
                    engine.setSpeechRate(1.05f)
                    engine.speak(clean, TextToSpeech.QUEUE_FLUSH, null, "dub-${System.currentTimeMillis()}")
                } catch (_: Throwable) {
                }
                return@runOnUiThread
            }
            pendingTts = clean to langTag
            if (engine == null) {
                try {
                    tts = TextToSpeech(applicationContext) { status ->
                        if (status == TextToSpeech.SUCCESS) {
                            ttsReady = true
                            try {
                                tts?.setAudioAttributes(
                                    AudioAttributes.Builder()
                                        .setUsage(AudioAttributes.USAGE_MEDIA)
                                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                        .build()
                                )
                            } catch (_: Throwable) {
                            }
                            val queued = pendingTts
                            pendingTts = null
                            if (queued != null) {
                                speakNativeText(queued.first, queued.second)
                            }
                        }
                    }
                } catch (_: Throwable) {
                    tts = null
                    ttsReady = false
                }
            }
        }
    }

    private fun stopNativeSpeaking() {
        pendingTts = null
        runOnUiThread {
            try {
                tts?.stop()
            } catch (_: Throwable) {
            }
        }
    }

    private fun startNativeSpeech(bcp47: String) {
        runOnUiThread {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                emitSpeechError("permission_denied")
                return@runOnUiThread
            }
            if (!SpeechRecognizer.isRecognitionAvailable(this)) {
                emitSpeechError("unavailable")
                return@runOnUiThread
            }
            stopNativeSpeech()
            speechLang = bcp47.ifBlank { "en-US" }
            speechActive = true
            try {
                val sr = SpeechRecognizer.createSpeechRecognizer(this)
                speechRecognizer = sr
                sr.setRecognitionListener(object : RecognitionListener {
                    override fun onReadyForSpeech(params: Bundle?) {}
                    override fun onBeginningOfSpeech() {}
                    override fun onRmsChanged(rmsdB: Float) {}
                    override fun onBufferReceived(buffer: ByteArray?) {}
                    override fun onEndOfSpeech() {}
                    override fun onEvent(eventType: Int, params: Bundle?) {}

                    override fun onPartialResults(partialResults: Bundle?) {
                        val list = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        val text = list?.firstOrNull()?.trim().orEmpty()
                        if (text.isNotBlank()) emitSpeechResult(text, false)
                    }

                    override fun onResults(results: Bundle?) {
                        val list = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        val text = list?.firstOrNull()?.trim().orEmpty()
                        if (text.isNotBlank()) emitSpeechResult(text, true)
                        if (speechActive) {
                            Handler(Looper.getMainLooper()).postDelayed({
                                if (speechActive) {
                                    try {
                                        speechRecognizer?.startListening(createSpeechIntent(speechLang))
                                    } catch (_: Throwable) {
                                    }
                                }
                            }, 250L)
                        }
                    }

                    override fun onError(error: Int) {
                        if (!speechActive) return
                        when (error) {
                            SpeechRecognizer.ERROR_NO_MATCH,
                            SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                                Handler(Looper.getMainLooper()).postDelayed({
                                    if (speechActive) {
                                        try {
                                            speechRecognizer?.startListening(createSpeechIntent(speechLang))
                                        } catch (_: Throwable) {
                                        }
                                    }
                                }, 350L)
                            }
                            else -> {
                                val code = when (error) {
                                    SpeechRecognizer.ERROR_AUDIO -> "audio"
                                    SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission_denied"
                                    SpeechRecognizer.ERROR_CLIENT -> "client"
                                    SpeechRecognizer.ERROR_NETWORK,
                                    SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "network"
                                    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "busy"
                                    SpeechRecognizer.ERROR_SERVER -> "server"
                                    else -> "error_$error"
                                }
                                stopNativeSpeech()
                                emitSpeechError(code)
                            }
                        }
                    }
                })
                sr.startListening(createSpeechIntent(speechLang))
            } catch (_: Throwable) {
                stopNativeSpeech()
                emitSpeechError("init_failed")
            }
        }
    }

    private fun stopNativeSpeech() {
        speechActive = false
        val sr = speechRecognizer ?: return
        speechRecognizer = null
        runOnUiThread {
            try {
                sr.stopListening()
                sr.cancel()
                sr.destroy()
            } catch (_: Throwable) {
            }
        }
    }

    private fun startBackgroundServiceIfSignedIn() {
        val token = getSharedPreferences(RelayMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
            .getString(RelayMessagingService.KEY_STREAM_TOKEN, "")
            .orEmpty()
        if (token.isNotBlank()) {
            RelayBackgroundService.start(this)
        }
    }

    private fun refreshFcmTokenIfConfigured() {
        try {
            if (FirebaseApp.getApps(this).isEmpty()) return
            FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                getSharedPreferences(RelayMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(RelayMessagingService.KEY_FCM_TOKEN, token)
                    .apply()
            }
        } catch (_: Throwable) {
        }
    }

    inner class RelayJsBridge {
        @JavascriptInterface
        fun isNativeApp(): Boolean = true

        @JavascriptInterface
        fun getFcmToken(): String {
            if (!isTrustedRelayOrigin()) return ""
            return getSharedPreferences(RelayMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
                .getString(RelayMessagingService.KEY_FCM_TOKEN, "")
                .orEmpty()
        }

        @JavascriptInterface
        fun consumePendingShare(): String {
            if (!isTrustedRelayOrigin()) return ""
            val raw = pendingShareJson
            pendingShareJson = ""
            return raw
        }

        @JavascriptInterface
        fun startBackgroundConnection(streamToken: String) {
            if (!isTrustedRelayOrigin()) return
            val clean = streamToken.trim()
            if (clean.length < 16) return
            getSharedPreferences(RelayMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(RelayMessagingService.KEY_STREAM_TOKEN, clean)
                .apply()
            RelayBackgroundService.start(applicationContext)
        }

        @JavascriptInterface
        fun stopBackgroundConnection() {
            if (!isTrustedRelayOrigin()) return
            getSharedPreferences(RelayMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .remove(RelayMessagingService.KEY_STREAM_TOKEN)
                .apply()
            RelayBackgroundService.stop(applicationContext)
        }

        @JavascriptInterface
        fun isBackgroundConnected(): Boolean = isTrustedRelayOrigin() && RelayBackgroundService.isConnected

        @JavascriptInterface
        fun getNativeDiagnostics(): String {
            if (!isTrustedRelayOrigin()) return "{}"
            val prefs = getSharedPreferences(RelayMessagingService.PREFS_NAME, Context.MODE_PRIVATE)
            val hasToken = !prefs.getString(RelayMessagingService.KEY_STREAM_TOKEN, "").isNullOrBlank()
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            val notificationsGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
            } else {
                true
            }
            val canFullScreen = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                nm.canUseFullScreenIntent()
            } else {
                true
            }
            val canOverlay = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Settings.canDrawOverlays(this@MainActivity)
            } else {
                true
            }
            val ignoringBatteryOpt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pm.isIgnoringBatteryOptimizations(packageName)
            } else {
                true
            }
            return JSONObject().apply {
                put("isNative", true)
                put("connected", RelayBackgroundService.isConnected)
                put("hasToken", hasToken)
                put("notificationsGranted", notificationsGranted)
                put("canFullScreen", canFullScreen)
                put("canOverlay", canOverlay)
                put("ignoringBatteryOpt", ignoringBatteryOpt)
                put("lastError", RelayBackgroundService.lastError)
                put("lastConnectedAt", RelayBackgroundService.lastConnectedAt)
            }.toString()
        }

        @JavascriptInterface
        fun openCallPermissionSettings() {
            if (!isTrustedRelayOrigin()) return
            runOnUiThread {
                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                val intent = when {
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && !nm.canUseFullScreenIntent() ->
                        Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT).apply {
                            data = Uri.parse("package:$packageName")
                        }
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !pm.isIgnoringBatteryOptimizations(packageName) ->
                        Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                            data = Uri.parse("package:$packageName")
                        }
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this@MainActivity) ->
                        Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION).apply {
                            data = Uri.parse("package:$packageName")
                        }
                    else ->
                        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                            data = Uri.parse("package:$packageName")
                        }
                }
                try {
                    startActivity(intent)
                } catch (_: Throwable) {
                }
            }
        }

        @JavascriptInterface
        fun triggerTestIncomingCall() {
            if (!isTrustedRelayOrigin()) return
            IncomingCallManager.startIncomingCall(
                context = applicationContext,
                callId = "test-${System.currentTimeMillis()}",
                callerName = "allgood? Test Call",
                kind = "video",
                convId = "",
                userId = "",
                rejectToken = "",
                postNotification = true
            )
        }

        @JavascriptInterface
        fun dismissIncomingCall(callId: String) {
            if (!isTrustedRelayOrigin()) return
            IncomingCallManager.markHandledAndStop(applicationContext, callId.trim())
        }

        @JavascriptInterface
        fun startGoogleSignIn(mode: String) {
            if (!isTrustedRelayOrigin()) return
            val safeMode = if (mode == "merge") "merge" else "login"
            val url = Uri.parse("$RELAY_ORIGIN/auth/native-google?mode=$safeMode")
            runOnUiThread {
                try {
                    CustomTabsIntent.Builder()
                        .setShowTitle(true)
                        .build()
                        .launchUrl(this@MainActivity, url)
                } catch (_: Throwable) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, url))
                    } catch (_: Throwable) {
                    }
                }
            }
        }

        @JavascriptInterface
        fun consumePendingGoogleAuth(): String {
            if (!isTrustedRelayOrigin()) return ""
            val code = pendingGoogleCode
            val mode = pendingGoogleMode
            if (code.isBlank()) return ""
            pendingGoogleCode = ""
            return JSONObject().apply {
                put("code", code)
                put("mode", mode)
            }.toString()
        }

        @JavascriptInterface
        fun triggerDelayedTestCall(delayMs: Int) {
            if (!isTrustedRelayOrigin()) return
            val safeDelay = delayMs.coerceIn(0, 15_000).toLong()
            Handler(Looper.getMainLooper()).postDelayed({
                IncomingCallManager.startIncomingCall(
                    context = applicationContext,
                    callId = "test-lock-${System.currentTimeMillis()}",
                    callerName = "allgood? Lock-Screen Test",
                    kind = "video",
                    convId = "",
                    userId = "",
                    rejectToken = "",
                    postNotification = true
                )
            }, safeDelay)
        }

        @JavascriptInterface
        fun getAppVersion(): String {
            if (!isTrustedRelayOrigin()) return ""
            return BuildConfig.VERSION_NAME
        }

        @JavascriptInterface
        fun getUpdateState(): String {
            if (!isTrustedRelayOrigin()) return "{}"
            return AppUpdater.getStateJson()
        }

        @JavascriptInterface
        fun checkForUpdates() {
            if (!isTrustedRelayOrigin()) return
            AppUpdater.checkForUpdates(applicationContext, manual = true)
        }

        @JavascriptInterface
        fun installUpdate() {
            if (!isTrustedRelayOrigin()) return
            runOnUiThread {
                AppUpdater.downloadOrInstall(this@MainActivity)
            }
        }

        @JavascriptInterface
        fun isSpeechRecognitionAvailable(): Boolean {
            if (!isTrustedRelayOrigin()) return false
            return SpeechRecognizer.isRecognitionAvailable(this@MainActivity)
        }

        @JavascriptInterface
        fun startSpeechRecognition(bcp47Lang: String) {
            if (!isTrustedRelayOrigin()) return
            startNativeSpeech(bcp47Lang)
        }

        @JavascriptInterface
        fun stopSpeechRecognition() {
            if (!isTrustedRelayOrigin()) return
            stopNativeSpeech()
        }

        @JavascriptInterface
        fun speakText(text: String, bcp47Lang: String) {
            if (!isTrustedRelayOrigin()) return
            speakNativeText(text, bcp47Lang)
        }

        @JavascriptInterface
        fun stopSpeaking() {
            if (!isTrustedRelayOrigin()) return
            stopNativeSpeaking()
        }
    }

    companion object {
        const val RELAY_ORIGIN = OriginSecurity.CANONICAL_ORIGIN
        val TRUSTED_ORIGINS = setOf(RELAY_ORIGIN)
        const val RELAY_START_URL = OriginSecurity.START_URL
        const val EXTRA_NAV_URL = "extra_nav_url"
        const val EXTRA_ANSWER_CALL_ID = "extra_answer_call_id"

        @Volatile
        var isInForeground: Boolean = false

        fun createAnswerIntent(context: Context, callId: String, convId: String): Intent {
            val targetUrl = OriginSecurity.buildAnswerCallUrl(callId, convId)
            return Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_NAV_URL, targetUrl)
                putExtra(EXTRA_ANSWER_CALL_ID, callId)
            }
        }
    }
}
