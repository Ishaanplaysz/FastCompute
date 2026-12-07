package com.fastcompute.app.auth

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.fastcompute.app.MainActivity
import com.fastcompute.app.R

/**
 * Keeps FastCompute awake while Google sign-in is open in the browser.
 *
 * Android freezes an app about 10-25 seconds after it goes to the background (measured on Android 16:
 * oom_adj 900 after ~13 s, cgroup.freeze=1 after ~25 s). The one-time sign-in helper ([LoopbackServer] on
 * 127.0.0.1) lives in this app, so a frozen app can't answer when Google sends the browser back: the
 * browser just waits and the sign-in never finishes. A short foreground service keeps the app running
 * until the sign-in is done. Android allows a "short service" about 3 minutes; when that runs out the
 * service stops and the sign-in still finishes as soon as the person comes back to the app.
 *
 * After a successful sign-in it stays on until the app is back in front (at most 90 seconds): Android 15+
 * blocks the network of background apps, and the new account loads while the browser is still showing.
 */
class SignInService : Service() {
    private var foreground = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Always go to the foreground first: stopping a service started with startForegroundService()
        // before it called startForeground() crashes the app.
        foreground = goForeground()
        if (!foreground) {
            stopSelf()
            return START_NOT_STICKY
        }
        running = this
        if (!wanted) stopNow()
        return START_NOT_STICKY
    }

    private fun goForeground(): Boolean = try {
        val notification = notification(this)
        if (Build.VERSION.SDK_INT >= 34) {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        true
    } catch (e: Exception) {
        // e.g. not allowed right now: the sign-in still works if the person is quick or comes back to the app.
        Log.w(TAG, "could not keep the app awake for sign-in: ${e.javaClass.simpleName}")
        false
    }

    /** Android 14: the short service's time is up. It has to stop now. */
    override fun onTimeout(startId: Int) {
        timeUp()
    }

    /** Android 15+ calls this one. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        timeUp()
    }

    private fun timeUp() {
        if (!timedOut) Log.i(TAG, "sign-in keep-awake time is up")
        timedOut = true
        stopNow()
    }

    private fun stopNow() {
        if (running === this) running = null
        if (foreground) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            foreground = false
        }
        stopSelf()
    }

    override fun onDestroy() {
        if (running === this) running = null
        super.onDestroy()
    }

    companion object {
        private const val TAG = "FastCompute"
        private const val CHANNEL_ID = "sign_in"
        private const val NOTIFICATION_ID = 7101

        /** True while a sign-in wants the app kept awake. */
        @Volatile
        private var wanted = false

        /** Android's time for the keep-awake ran out (about 3 minutes) before the sign-in finished. */
        @Volatile
        var timedOut = false
            private set

        /** The running service (main thread only). */
        private var running: SignInService? = null

        /** True while the keep-awake service is in the foreground (for tests and logs). */
        val isRunning: Boolean get() = running != null

        /** Call on the main thread, while the app is on screen (right before opening the browser). */
        fun start(context: Context) {
            wanted = true
            timedOut = false
            if (running != null) {
                // Still awake from the last sign-in: the notification says "Signing in" again.
                try {
                    context.getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification(context))
                } catch (e: Exception) {
                    Log.w(TAG, "could not update the sign-in notification: ${e.javaClass.simpleName}")
                }
                return
            }
            try {
                ContextCompat.startForegroundService(context, Intent(context, SignInService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "could not start the sign-in keep-awake service: ${e.javaClass.simpleName}")
            }
        }

        /** Call on the main thread when the sign-in is over (done, failed or cancelled). */
        fun stop() {
            wanted = false
            running?.stopNow()
        }

        /** Signed in: the notification now says so, and tapping it opens FastCompute (the easiest way back). */
        fun signedIn(context: Context) {
            if (running == null) return
            try {
                context.getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification(context, done = true))
            } catch (e: Exception) {
                Log.w(TAG, "could not update the sign-in notification: ${e.javaClass.simpleName}")
            }
        }

        private fun notification(context: Context, done: Boolean = false): Notification {
            val manager = context.getSystemService(NotificationManager::class.java)
            if (manager.getNotificationChannel(CHANNEL_ID) == null) {
                val channel = NotificationChannel(CHANNEL_ID, "Signing in", NotificationManager.IMPORTANCE_LOW)
                channel.description = "Shown while you sign in with Google."
                channel.setShowBadge(false)
                manager.createNotificationChannel(channel)
            }
            val open = PendingIntent.getActivity(
                context,
                0,
                Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            return NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_fastcompute)
                .setContentTitle(if (done) "You're signed in" else "Signing in to FastCompute")
                .setContentText(if (done) "Tap to open FastCompute." else "Finish signing in with Google in the browser.")
                .setContentIntent(open)
                .setOngoing(true)
                .setSilent(true)
                .setCategory(NotificationCompat.CATEGORY_PROGRESS)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .build()
        }
    }
}
