package com.relay.messenger

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.NotificationCompat

object RelayPushDispatcher {

    fun dispatch(context: Context, data: Map<String, String>) {
        NotificationChannels.ensureAll(context)
        val type = data["type"].orEmpty()

        when (type) {
            "call_invite" -> {
                // Ring & post full-screen CallStyle directly from the active process /
                // RelayBackgroundService — avoids Android 14/15 second foreground-service blocks.
                IncomingCallManager.startIncomingCall(
                    context = context,
                    callId = data["callId"].orEmpty().ifBlank { "call-${System.currentTimeMillis()}" },
                    callerName = data["callerName"].orEmpty().ifBlank { "allgood? Caller" },
                    kind = data["kind"].orEmpty().ifBlank { "audio" },
                    convId = data["conversationId"].orEmpty(),
                    userId = data["userId"].orEmpty(),
                    rejectToken = data["rejectToken"].orEmpty(),
                    postNotification = true
                )
            }

            "call_dismiss" -> {
                IncomingCallManager.markHandledAndStop(context, data["callId"].orEmpty())
            }

            "call_ended" -> {
                val endedCallId = data["callId"].orEmpty()
                val alreadyHandled = IncomingCallManager.wasHandled(endedCallId)
                IncomingCallManager.markHandledAndStop(context, endedCallId)
                if (!alreadyHandled) {
                    showMessageNotification(
                        context = context,
                        title = data["title"].orEmpty().ifBlank { "Missed call" },
                        body = data["body"].orEmpty().ifBlank { "Missed call on allgood?" },
                        path = data["url"].orEmpty().ifBlank { "/chat" },
                        tag = data["tag"].orEmpty().ifBlank { "missed-call" }
                    )
                }
            }

            else -> {
                if (type != "test" && MainActivity.isInForeground) return
                showMessageNotification(
                    context = context,
                    title = data["title"].orEmpty().ifBlank { "allgood?" },
                    body = data["body"].orEmpty().ifBlank { "New message" },
                    path = data["url"].orEmpty().ifBlank { "/chat" },
                    tag = data["tag"].orEmpty().ifBlank { "relay-msg" }
                )
            }
        }
    }

    private fun showMessageNotification(
        context: Context,
        title: String,
        body: String,
        path: String,
        tag: String
    ) {
        val safeNavUrl = OriginSecurity.buildSafeNotificationUrl(path)
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(MainActivity.EXTRA_NAV_URL, safeNavUrl)
        }
        val pending = PendingIntent.getActivity(
            context,
            tag.hashCode(),
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val soundUri = Uri.parse("android.resource://${context.packageName}/${R.raw.relay_notification}")
        val notif = NotificationCompat.Builder(context, NotificationChannels.MESSAGES_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setSound(soundUri)
            .setContentIntent(pending)
            .build()

        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(tag.hashCode(), notif)
    }
}
