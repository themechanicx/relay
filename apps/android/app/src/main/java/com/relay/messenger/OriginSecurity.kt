package com.relay.messenger

import java.net.URI
import java.net.URLEncoder

object OriginSecurity {
    const val CANONICAL_ORIGIN = "https://allgood-chat.vercel.app"
    const val CANONICAL_HOST = "allgood-chat.vercel.app"
    const val START_URL = "$CANONICAL_ORIGIN/chat"

    fun extractOrigin(rawUrl: String?): String {
        if (rawUrl.isNullOrBlank()) return ""
        val trimmed = rawUrl.trim()
        if (trimmed.contains('\r') || trimmed.contains('\n') || trimmed.contains('\\')) return ""
        return try {
            val uri = URI(trimmed)
            if (uri.rawUserInfo != null) return ""
            val scheme = uri.scheme?.lowercase() ?: return ""
            if (scheme != "https" && scheme != "http") return ""
            val host = uri.host?.lowercase() ?: return ""
            val port = uri.port
            val isDefaultPort = port == -1 || (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
            val portPart = if (isDefaultPort) "" else ":$port"
            "$scheme://$host$portPart"
        } catch (_: Throwable) {
            ""
        }
    }

    fun isTrustedOrigin(rawUrl: String?): Boolean {
        return extractOrigin(rawUrl) == CANONICAL_ORIGIN
    }

    fun shouldKeepInWebView(rawUrl: String?): Boolean {
        return isTrustedOrigin(rawUrl)
    }

    fun isBridgeCallAllowed(currentPageOrigin: String?): Boolean {
        return currentPageOrigin == CANONICAL_ORIGIN
    }

    fun sanitizeNavUrl(rawUrl: String?): String? {
        if (rawUrl.isNullOrBlank()) return null
        val trimmed = rawUrl.trim()
        if (trimmed.contains('\r') || trimmed.contains('\n') || trimmed.contains('\\')) return null
        return try {
            val uri = URI(trimmed)
            if (uri.rawUserInfo != null) return null
            val scheme = uri.scheme?.lowercase() ?: return null
            val host = uri.host?.lowercase() ?: return null
            val port = uri.port
            if (scheme != "https" || host != CANONICAL_HOST || (port != -1 && port != 443)) {
                return null
            }
            val rawPath = uri.rawPath.orEmpty()
            val normalizedPath = if (rawPath.isEmpty()) "/" else rawPath
            if (!normalizedPath.startsWith("/") || normalizedPath.startsWith("//")) return null
            if (hasDotDotSegment(normalizedPath)) return null

            val queryPart = uri.rawQuery?.let { "?$it" }.orEmpty()
            val fragmentPart = uri.rawFragment?.let { "#$it" }.orEmpty()
            "$CANONICAL_ORIGIN$normalizedPath$queryPart$fragmentPart"
        } catch (_: Throwable) {
            null
        }
    }

    fun buildSafeNotificationUrl(path: String?): String {
        val raw = path?.trim().orEmpty()
        if (
            raw.isBlank() ||
            !raw.startsWith("/") ||
            raw.startsWith("//") ||
            raw.contains('\\') ||
            raw.contains('\r') ||
            raw.contains('\n')
        ) {
            return START_URL
        }
        return sanitizeNavUrl("$CANONICAL_ORIGIN$raw") ?: START_URL
    }

    fun buildAnswerCallUrl(callId: String, convId: String): String {
        val encodedCall = URLEncoder.encode(callId.trim(), "UTF-8")
        val cleanConv = convId.trim()
        return if (cleanConv.isNotBlank()) {
            val encodedConv = URLEncoder.encode(cleanConv, "UTF-8")
            "$CANONICAL_ORIGIN/chat/$encodedConv?incomingCall=$encodedCall&autoAnswer=1"
        } else {
            "$CANONICAL_ORIGIN/chat?incomingCall=$encodedCall&autoAnswer=1"
        }
    }

    private fun hasDotDotSegment(rawPath: String): Boolean {
        val decodedLower = try {
            java.net.URLDecoder.decode(rawPath, "UTF-8").lowercase()
        } catch (_: Throwable) {
            rawPath.lowercase()
        }
        if (decodedLower.contains('\\')) return true
        return decodedLower.split('/').any { it == ".." }
    }
}
