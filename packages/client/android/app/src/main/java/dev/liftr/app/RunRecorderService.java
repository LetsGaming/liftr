package dev.liftr.app;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import java.io.File;
import java.io.IOException;
import java.util.function.Consumer;

/**
 * Records GPS fixes into a FixLog while a live run goes on, also with the screen off. A location
 * foreground service may only be started while the app is visible, so it is not restarted after the
 * system kills it: the app then offers to take up the recording again.
 *
 * <p>Everything here runs on the main thread, so a stop cannot race a fix.
 */
public class RunRecorderService extends Service implements LocationListener {

    static final String EXTRA_SESSION = "session";
    static final String EXTRA_TITLE = "title";
    static final String EXTRA_TEXT = "text";
    static final String EXTRA_CHANNEL_NAME = "channelName";

    private static final String TAG = "RunRecorder";
    private static final String CHANNEL_ID = "run_recording";
    private static final int NOTIFICATION_ID = 4201;
    private static final long INTERVAL_MS = 1000;
    /** A forgotten recording must not keep the device awake for ever. */
    private static final long WAKE_LOCK_TIMEOUT_MS = 24 * 60 * 60 * 1000L;

    private static RunRecorderService recording;
    /** Gets null once the recording runs, or the reason why it does not. */
    private static Consumer<Exception> startListener;
    private static Runnable fixListener;

    private String session;
    private FixLog log;
    private PowerManager.WakeLock wakeLock;

    static File directory(Context context) {
        // Not part of a device backup: the file holds where a person was.
        return new File(context.getNoBackupFilesDir(), "liverun");
    }

    static void setStartListener(Consumer<Exception> listener) {
        startListener = listener;
    }

    static void setFixListener(Runnable listener) {
        fixListener = listener;
    }

    /** The session that records now, or null. */
    static String recordingSession() {
        return recording == null ? null : recording.session;
    }

    static void stopRecording() {
        // halt() clears the static field.
        RunRecorderService service = recording;
        if (service != null) {
            service.halt();
            service.stopSelf();
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            // First, whatever follows: a service that was started this way must go to the foreground.
            showNotification(intent);
            record(intent.getStringExtra(EXTRA_SESSION));
            report(null);
        } catch (RuntimeException err) {
            Log.w(TAG, "recording did not start", err);
            halt();
            stopSelf();
            report(err);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        halt();
        super.onDestroy();
    }

    private static void report(Exception err) {
        Consumer<Exception> listener = startListener;
        startListener = null;
        if (listener != null) listener.accept(err);
    }

    private void showNotification(Intent intent) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(
            new NotificationChannel(CHANNEL_ID, intent.getStringExtra(EXTRA_CHANNEL_NAME), NotificationManager.IMPORTANCE_LOW)
        );
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_recording)
            .setContentTitle(intent.getStringExtra(EXTRA_TITLE))
            .setContentText(intent.getStringExtra(EXTRA_TEXT))
            .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setOngoing(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION : 0;
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type);
    }

    /** The plugin has checked the precise location permission before it started this service. */
    @SuppressLint("MissingPermission")
    private void record(String next) {
        if (recording == this && session.equals(next)) return;
        halt(false);
        log = new FixLog(directory(this), next);
        session = next;
        getSystemService(LocationManager.class)
            .requestLocationUpdates(LocationManager.GPS_PROVIDER, INTERVAL_MS, 0f, this, Looper.getMainLooper());
        wakeLock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "liftr:run-recorder");
        wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
        recording = this;
    }

    private void halt() {
        halt(true);
    }

    private void halt(boolean leaveForeground) {
        getSystemService(LocationManager.class).removeUpdates(this);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        wakeLock = null;
        if (recording == this) recording = null;
        if (leaveForeground) ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
    }

    @Override
    public void onLocationChanged(@NonNull Location location) {
        if (recording != this) return;
        long time = FixLog.fixTimeMs(
            System.currentTimeMillis(),
            SystemClock.elapsedRealtimeNanos(),
            location.getElapsedRealtimeNanos()
        );
        try {
            log.append(
                time,
                location.getLatitude(),
                location.getLongitude(),
                location.hasAltitude() ? location.getAltitude() : null,
                location.hasAccuracy() ? (double) location.getAccuracy() : null
            );
        } catch (IOException err) {
            Log.w(TAG, "a fix was not written", err);
            return;
        }
        if (fixListener != null) fixListener.run();
    }

    // Android 10 and older require these three: the interface has no default for them there.
    @Override
    public void onProviderEnabled(@NonNull String provider) {}

    @Override
    public void onProviderDisabled(@NonNull String provider) {}

    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}
}
