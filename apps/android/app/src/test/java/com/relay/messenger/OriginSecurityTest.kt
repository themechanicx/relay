package com.relay.messenger

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OriginSecurityTest {

    @Test
    fun canonicalAnswerCallUrlAcceptedForColdStartAndNewIntent() {
        val url = OriginSecurity.buildAnswerCallUrl("call-123", "conv/abc")
        assertEquals(
            "https://allgood-chat.vercel.app/chat/conv%2Fabc?incomingCall=call-123&autoAnswer=1",
            url,
        )
        assertEquals(url, OriginSecurity.sanitizeNavUrl(url))

        val noConvUrl = OriginSecurity.buildAnswerCallUrl("call-999", "")
        assertEquals(
            "https://allgood-chat.vercel.app/chat?incomingCall=call-999&autoAnswer=1",
            noConvUrl,
        )
        assertEquals(noConvUrl, OriginSecurity.sanitizeNavUrl(noConvUrl))
    }

    @Test
    fun notificationUrlsAcceptSafePathsAndRejectOpenRedirects() {
        val valid = OriginSecurity.buildSafeNotificationUrl("/chat/507f1f77bcf86cd799439011")
        assertEquals("https://allgood-chat.vercel.app/chat/507f1f77bcf86cd799439011", valid)
        assertEquals(valid, OriginSecurity.sanitizeNavUrl(valid))

        assertEquals(OriginSecurity.START_URL, OriginSecurity.buildSafeNotificationUrl("//evil.com/phish"))
        assertEquals(OriginSecurity.START_URL, OriginSecurity.buildSafeNotificationUrl("/\\evil.com/phish"))
        assertEquals(OriginSecurity.START_URL, OriginSecurity.buildSafeNotificationUrl("https://evil.com"))
        assertEquals(OriginSecurity.START_URL, OriginSecurity.buildSafeNotificationUrl("/chat/../admin"))
        assertEquals(OriginSecurity.START_URL, OriginSecurity.buildSafeNotificationUrl("/chat\r\nX-Test: 1"))
    }

    @Test
    fun sanitizeNavUrlRejectsLegacySpoofedAndUnsafeUrls() {
        assertNull(OriginSecurity.sanitizeNavUrl(null))
        assertNull(OriginSecurity.sanitizeNavUrl(""))
        assertNull(OriginSecurity.sanitizeNavUrl("https://relay-two-woad.vercel.app/chat"))
        assertNull(OriginSecurity.sanitizeNavUrl("https://allgood-chat.vercel.app.evil.com/chat"))
        assertNull(OriginSecurity.sanitizeNavUrl("https://allgood-chat.vercel.app@evil.com/chat"))
        assertNull(OriginSecurity.sanitizeNavUrl("http://allgood-chat.vercel.app/chat"))
        assertNull(OriginSecurity.sanitizeNavUrl("https://allgood-chat.vercel.app:8443/chat"))
        assertNull(OriginSecurity.sanitizeNavUrl("javascript:alert(1)"))
        assertNull(OriginSecurity.sanitizeNavUrl("file:///etc/passwd"))
        assertNull(OriginSecurity.sanitizeNavUrl("https://allgood-chat.vercel.app/chat/%2e%2e/secret"))
        assertNotNull(OriginSecurity.sanitizeNavUrl("https://allgood-chat.vercel.app:443/chat"))
    }

    @Test
    fun shouldKeepInWebViewAndBridgeGuardsAllowOnlyCanonicalOrigin() {
        assertTrue(OriginSecurity.shouldKeepInWebView("https://allgood-chat.vercel.app/chat"))
        assertTrue(OriginSecurity.shouldKeepInWebView("https://allgood-chat.vercel.app:443/settings"))

        assertFalse(OriginSecurity.shouldKeepInWebView("https://relay-two-woad.vercel.app/chat"))
        assertFalse(OriginSecurity.shouldKeepInWebView("https://relay-server-dq37.onrender.com/api/health"))
        assertFalse(OriginSecurity.shouldKeepInWebView("https://accounts.google.com/o/oauth2/auth"))
        assertFalse(OriginSecurity.shouldKeepInWebView("https://evil.example/chat"))
        assertFalse(OriginSecurity.shouldKeepInWebView("http://allgood-chat.vercel.app/chat"))
        assertFalse(OriginSecurity.shouldKeepInWebView("https://allgood-chat.vercel.app@evil.example/chat"))

        assertTrue(OriginSecurity.isBridgeCallAllowed(OriginSecurity.extractOrigin("https://allgood-chat.vercel.app/chat")))
        assertFalse(OriginSecurity.isBridgeCallAllowed(""))
        assertFalse(OriginSecurity.isBridgeCallAllowed(OriginSecurity.extractOrigin("https://relay-two-woad.vercel.app/chat")))
        assertFalse(OriginSecurity.isBridgeCallAllowed(OriginSecurity.extractOrigin("https://accounts.google.com")))
        assertFalse(OriginSecurity.isBridgeCallAllowed(OriginSecurity.extractOrigin("https://allgood-chat.vercel.app:8443/chat")))
        assertFalse(OriginSecurity.isBridgeCallAllowed(OriginSecurity.extractOrigin("https://allgood-chat.vercel.app@evil.com")))
    }
}
