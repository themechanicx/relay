package com.relay.messenger

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdaterPolicyTest {

    @Test
    fun allowsOnlyCanonicalAllGoodHttpsReleaseUrls() {
        assertTrue(
            AppUpdaterPolicy.isAllowedApkUrl(
                "https://github.com/themechanicx/allgood/releases/download/v1.2.3/AllGood-Android.apk",
            ),
        )
        assertTrue(
            AppUpdaterPolicy.isAllowedApkUrl(
                "https://github.com/themechanicx/allgood/releases/latest/download/AllGood-Android.apk",
            ),
        )
    }

    @Test
    fun rejectsLegacyRelayInsecureAndExternalApkUrls() {
        assertFalse(
            AppUpdaterPolicy.isAllowedApkUrl(
                "https://github.com/themechanicx/relay/releases/download/v1.2.2/AllGood-Android.apk",
            ),
        )
        assertFalse(
            AppUpdaterPolicy.isAllowedApkUrl(
                "http://github.com/themechanicx/allgood/releases/download/v1.2.3/AllGood-Android.apk",
            ),
        )
        assertFalse(
            AppUpdaterPolicy.isAllowedApkUrl("https://evil.example/AllGood-Android.apk"),
        )
        assertFalse(AppUpdaterPolicy.isAllowedApkUrl(""))
    }
}
