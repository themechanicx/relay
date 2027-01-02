package com.relay.messenger

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

internal object AppUpdaterPolicy {
    private val ALLOWED_APK_PREFIXES = listOf(
        "https://github.com/themechanicx/allgood/releases/"
    )

    fun isAllowedApkUrl(url: String): Boolean {
        val trimmed = url.trim()
        return trimmed.startsWith("https://") && ALLOWED_APK_PREFIXES.any { trimmed.startsWith(it) }
    }
}

object AppUpdater {
    private const val PREFS_NAME = "relay_updater_prefs"
    private const val KEY_CACHED_VERSION_CODE = "cached_version_code"
    private const val KEY_CACHED_SHA256 = "cached_sha256"
    private const val MANIFEST_URL = "https://allgood-chat.vercel.app/app-version"
    private const val UPDATES_DIR_NAME = "updates"

    internal fun isAllowedApkUrl(url: String): Boolean = AppUpdaterPolicy.isAllowedApkUrl(url)
    private const val APK_FILE_NAME = "relay-update.apk"
    private const val TMP_FILE_NAME = "relay-update.apk.tmp"
    private const val MAX_APK_BYTES = 200L * 1024L * 1024L
    private const val MIN_APK_BYTES = 1_000_000L
    private const val MAX_REDIRECTS = 5
    private val SHA256_REGEX = Regex("^[a-f0-9]{64}$")

    private val mainHandler = Handler(Looper.getMainLooper())
    private val checkInFlight = AtomicBoolean(false)
    private val downloadInFlight = AtomicBoolean(false)
    private val lock = Any()

    @Volatile
    private var stateListener: ((String) -> Unit)? = null

    private var status: String = "idle"
    private var latestVersion: String = ""
    private var latestVersionCode: Int = 0
    private var progress: Int = 0
    private var releaseNotes: String = ""
    private var error: String = ""
    private var apkUrl: String = ""
    private var expectedSha256: String = ""
    private var expectedSize: Long = 0L

    fun setListener(listener: ((String) -> Unit)?) {
        stateListener = listener
    }

    fun getStateJson(): String {
        synchronized(lock) {
            return JSONObject().apply {
                put("supported", BuildConfig.ENABLE_SELF_UPDATER)
                put("platform", "android")
                put("currentVersion", BuildConfig.VERSION_NAME)
                put("currentVersionCode", BuildConfig.VERSION_CODE)
                put("status", status)
                put("latestVersion", latestVersion)
                put("latestVersionCode", latestVersionCode)
                put("progress", progress)
                put("releaseNotes", releaseNotes)
                put("error", error)
            }.toString()
        }
    }

    private fun emitState() {
        val snapshot = getStateJson()
        val cb = stateListener ?: return
        mainHandler.post { cb.invoke(snapshot) }
    }

    private fun updatesDir(context: Context): File = File(context.cacheDir, UPDATES_DIR_NAME)

    private fun apkFile(context: Context): File = File(updatesDir(context), APK_FILE_NAME)

    private fun tmpFile(context: Context): File = File(updatesDir(context), TMP_FILE_NAME)

    fun cleanupObsoleteCache(context: Context) {
        try {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val cachedCode = prefs.getInt(KEY_CACHED_VERSION_CODE, 0)
            if (cachedCode <= BuildConfig.VERSION_CODE) {
                val dir = updatesDir(context)
                if (dir.exists()) {
                    dir.deleteRecursively()
                }
                prefs.edit().remove(KEY_CACHED_VERSION_CODE).remove(KEY_CACHED_SHA256).apply()
            }
        } catch (_: Throwable) {
            // Ignore cache cleanup errors.
        }
    }

    private fun computeSha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(16 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun hasVerifiedCachedApk(context: Context, versionCode: Int, sha256: String): Boolean {
        if (versionCode <= BuildConfig.VERSION_CODE || sha256.isBlank()) return false
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val cachedCode = prefs.getInt(KEY_CACHED_VERSION_CODE, 0)
        val cachedSha = prefs.getString(KEY_CACHED_SHA256, "").orEmpty()
        val file = apkFile(context)
        if (cachedCode != versionCode || cachedSha != sha256 || !file.exists()) return false
        return try {
            computeSha256(file) == sha256
        } catch (_: Throwable) {
            false
        }
    }

    fun checkForUpdates(context: Context, manual: Boolean) {
        if (!BuildConfig.ENABLE_SELF_UPDATER) return
        if (!checkInFlight.compareAndSet(false, true)) return

        if (manual) {
            synchronized(lock) {
                if (status != "downloading") {
                    status = "checking"
                    error = ""
                }
            }
            emitState()
        }

        val appContext = context.applicationContext
        Thread({
            try {
                val conn = (URL(MANIFEST_URL).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 10_000
                    readTimeout = 10_000
                    instanceFollowRedirects = false
                    setRequestProperty("Accept", "application/json")
                    setRequestProperty("User-Agent", "AllGoodAndroid/${BuildConfig.VERSION_NAME}")
                }
                val code = conn.responseCode
                if (code != HttpURLConnection.HTTP_OK) {
                    conn.disconnect()
                    throw IllegalStateException("Update server returned HTTP $code")
                }
                val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                    val chars = CharArray(8192)
                    val sb = StringBuilder()
                    var total = 0
                    while (true) {
                        val n = reader.read(chars)
                        if (n <= 0) break
                        total += n
                        if (total > 64 * 1024) throw IllegalStateException("Update manifest too large")
                        sb.append(chars, 0, n)
                    }
                    sb.toString()
                }
                conn.disconnect()

                val root = JSONObject(body)
                val androidObj = root.optJSONObject("android")
                    ?: throw IllegalStateException("No Android update metadata available")

                val remoteCode = androidObj.optInt("versionCode", 0)
                val remoteVersion = androidObj.optString("versionName", "").trim()
                val remoteUrl = androidObj.optString("apkUrl", "").trim()
                val remoteSha = androidObj.optString("sha256", "").trim().lowercase()
                val remoteSize = androidObj.optLong("sizeBytes", 0L)
                val remoteNotes = androidObj.optString("releaseNotes", "").trim().take(500)

                if (
                    remoteCode <= 0 ||
                    remoteVersion.isBlank() ||
                    remoteVersion.length > 32 ||
                    !isAllowedApkUrl(remoteUrl) ||
                    !SHA256_REGEX.matches(remoteSha) ||
                    remoteSize !in MIN_APK_BYTES..MAX_APK_BYTES
                ) {
                    throw IllegalStateException("Invalid update manifest")
                }

                if (remoteCode > BuildConfig.VERSION_CODE) {
                    val alreadyDownloaded = hasVerifiedCachedApk(appContext, remoteCode, remoteSha)
                    synchronized(lock) {
                        latestVersion = remoteVersion
                        latestVersionCode = remoteCode
                        apkUrl = remoteUrl
                        expectedSha256 = remoteSha
                        expectedSize = remoteSize
                        releaseNotes = remoteNotes
                        error = ""
                        if (status != "downloading") {
                            status = if (alreadyDownloaded) "downloaded" else "available"
                            progress = if (alreadyDownloaded) 100 else 0
                        }
                    }
                } else {
                    synchronized(lock) {
                        latestVersion = remoteVersion
                        latestVersionCode = remoteCode
                        apkUrl = ""
                        expectedSha256 = ""
                        expectedSize = 0L
                        error = ""
                        if (status != "downloading") {
                            status = if (manual) "up-to-date" else "idle"
                            progress = 0
                        }
                    }
                }
                emitState()
            } catch (t: Throwable) {
                if (manual) {
                    synchronized(lock) {
                        if (status != "downloading") {
                            status = "error"
                            error = (t.message ?: "Update check failed").take(120)
                        }
                    }
                    emitState()
                }
            } finally {
                checkInFlight.set(false)
            }
        }, "RelayUpdateCheck").apply {
            isDaemon = true
            start()
        }
    }

    private fun isAllowedDownloadHost(url: URL): Boolean {
        if (!url.protocol.equals("https", ignoreCase = true)) return false
        val host = url.host.lowercase()
        return host == "github.com" ||
            host.endsWith(".github.com") ||
            host == "githubusercontent.com" ||
            host.endsWith(".githubusercontent.com")
    }

    private fun openVerifiedHttpsStream(startUrl: String): HttpURLConnection {
        var current = URL(startUrl)
        var redirects = 0
        while (true) {
            if (!isAllowedDownloadHost(current)) {
                throw SecurityException("Untrusted update download host")
            }
            val conn = (current.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 15_000
                readTimeout = 30_000
                instanceFollowRedirects = false
                setRequestProperty("User-Agent", "AllGoodAndroid/${BuildConfig.VERSION_NAME}")
            }
            val code = conn.responseCode
            if (code in 300..399) {
                val location = conn.getHeaderField("Location")?.trim().orEmpty()
                conn.disconnect()
                if (location.isBlank() || redirects >= MAX_REDIRECTS) {
                    throw IllegalStateException("Too many redirects while downloading update")
                }
                current = URL(current, location)
                redirects += 1
                continue
            }
            if (code != HttpURLConnection.HTTP_OK) {
                conn.disconnect()
                throw IllegalStateException("Download failed with HTTP $code")
            }
            return conn
        }
    }

    fun downloadOrInstall(activity: AppCompatActivity) {
        if (!BuildConfig.ENABLE_SELF_UPDATER) return
        val appContext = activity.applicationContext

        val snapshotUrl: String
        val snapshotSha: String
        val snapshotCode: Int
        val snapshotSize: Long
        val snapshotStatus: String

        synchronized(lock) {
            snapshotUrl = apkUrl
            snapshotSha = expectedSha256
            snapshotCode = latestVersionCode
            snapshotSize = expectedSize
            snapshotStatus = status
        }

        if (snapshotStatus == "downloaded") {
            val file = apkFile(appContext)
            if (hasVerifiedCachedApk(appContext, snapshotCode, snapshotSha) && file.exists()) {
                launchInstaller(activity, file)
                return
            }
        }

        if (snapshotUrl.isBlank() || !SHA256_REGEX.matches(snapshotSha) || snapshotCode <= BuildConfig.VERSION_CODE) {
            checkForUpdates(appContext, manual = true)
            return
        }

        if (!downloadInFlight.compareAndSet(false, true)) return

        synchronized(lock) {
            status = "downloading"
            progress = 0
            error = ""
        }
        emitState()

        Thread({
            var conn: HttpURLConnection? = null
            val temp = tmpFile(appContext)
            val target = apkFile(appContext)
            try {
                val dir = updatesDir(appContext)
                if (!dir.exists()) dir.mkdirs()
                if (temp.exists()) temp.delete()

                conn = openVerifiedHttpsStream(snapshotUrl)
                val contentLength = conn.contentLengthLong.takeIf { it > 0L } ?: snapshotSize
                val digest = MessageDigest.getInstance("SHA-256")
                var bytesRead = 0L
                var lastPct = 0

                conn.inputStream.use { input ->
                    FileOutputStream(temp).use { output ->
                        val buf = ByteArray(16 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            bytesRead += n
                            if (bytesRead > MAX_APK_BYTES) {
                                throw IllegalStateException("Update file exceeded size limit")
                            }
                            digest.update(buf, 0, n)
                            output.write(buf, 0, n)
                            if (contentLength > 0L) {
                                val pct = ((bytesRead * 100L) / contentLength).toInt().coerceIn(0, 99)
                                if (pct - lastPct >= 5) {
                                    lastPct = pct
                                    synchronized(lock) { progress = pct }
                                    emitState()
                                }
                            }
                        }
                        output.fd.sync()
                    }
                }

                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (actualSha != snapshotSha) {
                    temp.delete()
                    throw SecurityException("Checksum verification failed")
                }

                if (target.exists()) target.delete()
                if (!temp.renameTo(target)) {
                    temp.copyTo(target, overwrite = true)
                    temp.delete()
                }

                appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putInt(KEY_CACHED_VERSION_CODE, snapshotCode)
                    .putString(KEY_CACHED_SHA256, snapshotSha)
                    .apply()

                synchronized(lock) {
                    status = "downloaded"
                    progress = 100
                    error = ""
                }
                emitState()

                mainHandler.post {
                    if (!activity.isFinishing && !activity.isDestroyed) {
                        launchInstaller(activity, target)
                    }
                }
            } catch (t: Throwable) {
                try {
                    if (temp.exists()) temp.delete()
                } catch (_: Throwable) {
                }
                synchronized(lock) {
                    status = "error"
                    progress = 0
                    error = (t.message ?: "Update download failed").take(120)
                }
                emitState()
            } finally {
                try {
                    conn?.disconnect()
                } catch (_: Throwable) {
                }
                downloadInFlight.set(false)
            }
        }, "RelayUpdateDownload").apply {
            isDaemon = true
            start()
        }
    }

    private fun launchInstaller(activity: AppCompatActivity, file: File) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
                val permIntent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}")
                )
                activity.startActivity(permIntent)
                return
            }
            val apkUri = FileProvider.getUriForFile(
                activity,
                "${activity.packageName}.fileprovider",
                file
            )
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(apkUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(installIntent)
        } catch (t: Throwable) {
            synchronized(lock) {
                status = "error"
                error = (t.message ?: "Could not open installer").take(120)
            }
            emitState()
        }
    }
}
